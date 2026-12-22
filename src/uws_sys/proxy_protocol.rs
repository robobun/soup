//! The PROXY protocol header parser for packages/bun-usockets/src/proxy_protocol.c.

use core::ffi::c_int;
use core::mem::{MaybeUninit, offset_of};
use core::net::IpAddr;

/// `struct us_proxy_record_t`: the client that a header names.
#[repr(C)]
struct Record {
    ip: [u8; 16],
    port: u16,
    /// 4 or 16, or 0 if the header names no client.
    ip_len: u8,
}

const _: () = assert!(
    size_of::<Record>() == 20
        && align_of::<Record>() == 2
        && offset_of!(Record, port) == 16
        && offset_of!(Record, ip_len) == 18
        // `US_PROXY_PREFIX_MAX`: the bytes that proxy_protocol.c keeps of a header that comes in parts.
        && bun_proxy_protocol::MAX_PREFIX_LEN == 107
);

/// How many bytes of the connection the header is that `data` starts with, 0 if more bytes have to come, or -1 if
/// `data` starts with no header. `record` is written for a header.
///
/// # Safety
/// `data` points to `len` bytes.
#[unsafe(no_mangle)]
unsafe extern "C" fn Bun__ProxyProtocol__parse(
    data: *const u8,
    len: usize,
    record: &mut MaybeUninit<Record>,
) -> c_int {
    // SAFETY: the contract of this function.
    let bytes = unsafe { bun_core::ffi::slice(data, len) };
    let header = match bun_proxy_protocol::parse(bytes) {
        Ok(Some(header)) => header,
        Ok(None) => return 0,
        Err(bun_proxy_protocol::Invalid) => return -1,
    };
    let mut ip = [0; 16];
    let (ip_len, port) = match header.source {
        None => (0, 0),
        Some(source) => {
            let len = match source.ip() {
                IpAddr::V4(v4) => {
                    let (start, _) = ip.split_at_mut(4);
                    start.copy_from_slice(&v4.octets());
                    4
                }
                IpAddr::V6(v6) => {
                    ip = v6.octets();
                    16
                }
            };
            (len, source.port())
        }
    };
    record.write(Record { ip, port, ip_len });
    c_int::try_from(header.len).unwrap_or(-1)
}
