/* The PROXY protocol on a listener (LIBUS_LISTEN_PROXY_PROTOCOL).
 * https://www.haproxy.org/download/2.9/doc/proxy-protocol.txt
 *
 * A load balancer writes a header in front of each connection, which names the client that it
 * accepted. The header is clear text also when TLS follows, so it is taken off the stream here,
 * where the bytes of a socket are read, and not by the owner of the socket.
 *
 * A socket that such a listener accepts has no owner. It is in a group of the listener whose
 * handlers are the two below, and us_socket_t.proxy_header_pending sends what it reads to
 * us_internal_proxy_protocol_on_data. When the header is whole, the socket moves to the group and
 * the kind that the listener accepts for, its owner hears on_open, and the bytes behind the header
 * are the first that the owner or TLS gets. A connection that starts with anything else is reset,
 * and one whose header does not come in time is closed. The owner hears of neither.
 *
 * The owner makes the ext of the block in on_open. Until then it holds a us_proxy_pending_t, for
 * a header that comes in more than one read. The client is kept behind the ext, where
 * us_socket_t.proxy_record points, and from there the remote address of the socket is read. */

#include "internal/internal.h"
#include "libusockets.h"
#include <stdint.h>
#include <string.h>

/* Defined in Rust (src/uws_sys/SocketKind.rs) so the ordinal tracks the enum. */
extern const unsigned char BUN_SOCKET_KIND_DYNAMIC;

/* Read in Rust (src/uws_sys/lib.rs), so that the bit is written down in one place. */
const int us_listen_proxy_protocol_option = LIBUS_LISTEN_PROXY_PROTOCOL;

/* src/uws_sys/proxy_protocol.rs: how many bytes of the connection the header is that `data`
 * starts with, 0 if more bytes have to come, or -1 if `data` starts with no header. It reads at
 * most US_PROXY_PREFIX_MAX bytes: a header can be longer, and what it has behind them says nothing. */
extern int Bun__ProxyProtocol__parse(const char *data, size_t length, struct us_proxy_record_t *record);
#define US_PROXY_PREFIX_MAX 107
_Static_assert(sizeof(struct us_proxy_record_t) == 20, "the record of Bun__ProxyProtocol__parse");

/* For the whole header, from accept. The owner's own timeouts start with on_open. */
#define US_PROXY_HEADER_SECONDS 10

struct us_proxy_listener_t {
    /* The sockets whose header is not whole. */
    struct us_socket_group_t pending;
    struct us_listen_socket_t *listen_socket;
    /* us_socket_t.proxy_record of the sockets: behind the ext of the owner. */
    uint16_t record_offset;
};

struct us_proxy_pending_t {
    /* What the header names. Valid once `parsed`. */
    struct us_proxy_record_t record;
    /* Bytes of a parsed header that have not come yet. */
    uint32_t skip;
    unsigned char parsed;
    unsigned char prefix_length;
    /* The start of a header that is not parsed, when it comes in more than one read. */
    char prefix[US_PROXY_PREFIX_MAX];
};

static struct us_socket_t *us_proxy_pending_close(struct us_socket_t *s) {
    return us_internal_socket_close_raw(s, LIBUS_SOCKET_CLOSE_CODE_CLEAN_SHUTDOWN, NULL);
}

static const struct us_socket_vtable_t us_proxy_pending_vtable = {
    .on_timeout = us_proxy_pending_close,
    .on_end = us_proxy_pending_close,
};

unsigned int us_internal_proxy_protocol_listener_size(void) {
    return sizeof(struct us_proxy_listener_t);
}

void us_internal_proxy_protocol_listen(struct us_listen_socket_t *ls) {
    struct us_proxy_listener_t *proxy = (struct us_proxy_listener_t *) (ls + 1);
    us_socket_group_init(&proxy->pending, ls->accept_group->loop, &us_proxy_pending_vtable, proxy);
    proxy->listen_socket = ls;
    const size_t record_offset = sizeof(struct us_socket_t) + ls->socket_ext_size;
    if (record_offset > UINT16_MAX) {
        BUN_PANIC("LIBUS_LISTEN_PROXY_PROTOCOL: the ext of a socket is too large for us_socket_t.proxy_record");
    }
    proxy->record_offset = (uint16_t) record_offset;

    ls->socket_ext_size += sizeof(struct us_proxy_record_t);
    if (ls->socket_ext_size < sizeof(struct us_proxy_pending_t)) {
        ls->socket_ext_size = sizeof(struct us_proxy_pending_t);
    }
    ls->proxy = proxy;
}

void us_internal_proxy_protocol_listener_closed(struct us_listen_socket_t *ls) {
    struct us_proxy_listener_t *proxy = ls->proxy;
    ls->proxy = NULL;
    /* The sockets without an owner end with their listener. us_listen_socket_open_proxied is for
     * an owner that goes on serving what has come. */
    us_socket_group_close_all_ex(&proxy->pending, 0, 1);
    us_socket_group_deinit(&proxy->pending);
}

/* `s` was accepted and linked as every socket of the listener is. */
void us_internal_proxy_protocol_accept(struct us_listen_socket_t *ls, struct us_socket_t *s) {
    struct us_proxy_listener_t *proxy = ls->proxy;
    us_socket_adopt(s, &proxy->pending, BUN_SOCKET_KIND_DYNAMIC, -1, -1);
    s->proxy_header_pending = 1;
    memset(us_socket_ext(s), 0, sizeof(struct us_proxy_pending_t));
    if (ls->ssl_ctx) {
        /* Now, so that every read of the socket before its handshake is done is one of those that
         * an iteration of the loop allows itself (us_internal_ssl_is_low_prio): also the read that
         * brings the ClientHello with the header, and one that brings the header alone. */
        us_internal_ssl_attach(s, ls->ssl_ctx, /*is_client*/ 0, NULL, ls);
    }
    us_socket_timeout(s, US_PROXY_HEADER_SECONDS);
}

/* How many of the `length` bytes at `data`, the next of the connection, are of its header, or -1
 * if the connection starts with no header. `*is_whole`: the header ends with them. */
static int us_proxy_protocol_take_header(struct us_socket_t *s, const char *data, int length, int *is_whole) {
    struct us_proxy_pending_t *pending = (struct us_proxy_pending_t *) us_socket_ext(s);
    int taken;

    if (pending->parsed) {
        taken = (uint32_t) length < pending->skip ? length : (int) pending->skip;
        pending->skip -= (uint32_t) taken;
    } else {
        /* Of `data` alone, or of `prefix` with the start of `data` behind it. */
        int header_length;
        int parsed_length = length;
        const int before = pending->prefix_length;
        if (!before) {
            header_length = Bun__ProxyProtocol__parse(data, (size_t) length, &pending->record);
        } else {
            const int room = US_PROXY_PREFIX_MAX - before;
            parsed_length = length < room ? length : room;
            memcpy(pending->prefix + before, data, (size_t) parsed_length);
            header_length = Bun__ProxyProtocol__parse(pending->prefix, (size_t) (before + parsed_length), &pending->record);
        }
        if (!header_length) {
            /* Bytes that are enough for the parser and that it does not decide on are no header. */
            if (before + parsed_length >= US_PROXY_PREFIX_MAX) {
                return -1;
            }
            if (!before) {
                memcpy(pending->prefix, data, (size_t) parsed_length);
            }
            pending->prefix_length = (unsigned char) (before + parsed_length);
            *is_whole = 0;
            return parsed_length;
        }
        if (header_length < 0) {
            return -1;
        }
        /* A header ends behind the bytes that left the parser undecided. */
        const int in_data = header_length - before;
        taken = in_data < length ? in_data : length;
        pending->parsed = 1;
        pending->skip = (uint32_t) (in_data - taken);
    }

    *is_whole = !pending->skip;
    return taken;
}

/* The header is whole: `data` is what the connection has behind it. */
static struct us_socket_t *us_proxy_protocol_open(struct us_socket_t *s, char *data, int length) {
    struct us_proxy_listener_t *proxy = (struct us_proxy_listener_t *) s->group->ext;
    struct us_listen_socket_t *ls = proxy->listen_socket;
    const struct us_proxy_record_t record = ((struct us_proxy_pending_t *) us_socket_ext(s))->record;

    s->proxy_header_pending = 0;
    if (record.ip_length) {
        s->proxy_record = proxy->record_offset;
        memcpy((char *) s + s->proxy_record, &record, sizeof(record));
    }

    struct us_socket_t *opened = us_socket_adopt(s, ls->accept_group, ls->accept_kind, -1, -1);
    if (!opened) {
        return us_internal_socket_close_raw(s, LIBUS_SOCKET_CLOSE_CODE_CONNECTION_RESET, NULL);
    }
    s = opened;

    char ip[16];
    int ip_length = sizeof(ip);
    us_socket_remote_address(s, ip, &ip_length);
    s = s->ssl ? us_internal_ssl_on_open(s, 0, ip, ip_length) : us_dispatch_open(s, 0, ip, ip_length);
    s = us_internal_socket_follow_adopted(s);
    if (!s || us_socket_is_closed(s) || !length) {
        return s;
    }
    return s->ssl ? us_internal_ssl_on_data(s, data, length) : us_dispatch_data(s, data, length);
}

struct us_socket_t *us_internal_proxy_protocol_on_data(struct us_socket_t *s, char *data, int length) {
    int is_whole = 0;
    const int taken = us_proxy_protocol_take_header(s, data, length, &is_whole);
    if (taken < 0) {
        /* "Abort the connection as soon as possible so that the sender gets a chance to notice." */
        return us_internal_socket_close_raw(s, LIBUS_SOCKET_CLOSE_CODE_CONNECTION_RESET, NULL);
    }
    if (!is_whole) {
        return s;
    }
    return us_proxy_protocol_open(s, data + taken, length - taken);
}

/* Opens `s` if the kernel has the rest of its header. The header is read and nothing behind it:
 * that is for the next read of the owner. */
static void us_proxy_protocol_open_if_queued(struct us_socket_t *s) {
    char peeked[512];
    for (;;) {
        const int length = (int) bsd_recv(us_poll_fd(&s->p), peeked, sizeof(peeked), MSG_DONTWAIT | MSG_PEEK);
        if (length <= 0) {
            return;
        }
        int is_whole = 0;
        const int taken = us_proxy_protocol_take_header(s, peeked, length, &is_whole);
        if (taken < 0 || bsd_recv(us_poll_fd(&s->p), peeked, taken, MSG_DONTWAIT) != taken) {
            return;
        }
        if (is_whole) {
            us_proxy_protocol_open(s, NULL, 0);
            return;
        }
    }
}

void us_listen_socket_open_proxied(struct us_listen_socket_t *ls) {
    struct us_proxy_listener_t *proxy = ls->proxy;
    if (!proxy) {
        return;
    }
    struct us_socket_group_t *pending = &proxy->pending;
    pending->iterator = pending->head_sockets;
    while (pending->iterator) {
        struct us_socket_t *s = pending->iterator;
        pending->iterator = s->next;
        us_proxy_protocol_open_if_queued(s);
    }
    /* A socket that waits for its turn at a TLS handshake is in the queue of the loop. */
    for (struct us_socket_t *s = pending->low_prio_count ? pending->loop->data.low_prio_head : NULL, *next; s; s = next) {
        next = s->next;
        if (s->group == pending) {
            us_proxy_protocol_open_if_queued(s);
        }
    }
}
