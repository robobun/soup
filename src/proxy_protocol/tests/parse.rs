use core::net::SocketAddr;

use bun_proxy_protocol::{Header, Invalid, MAX_PREFIX_LEN, parse};

#[bun_core::define_linked(bun_alloc)]
fn __bun_crash_handler_out_of_memory() -> ! {
    panic!("out of memory");
}

/// Stands in for highway_strings.cpp.
#[unsafe(no_mangle)]
unsafe extern "C" fn highway_index_of_char(text: *const u8, len: usize, byte: u8) -> usize {
    // SAFETY: the caller passes a slice, as a pointer and a length.
    let text = unsafe { core::slice::from_raw_parts(text, len) };
    text.iter().take_while(|&&other| other != byte).count()
}

const SIGNATURE: &[u8] = b"\r\n\r\n\0\r\nQUIT\n";

fn header(len: usize, source: Option<&str>) -> Result<Option<Header>, Invalid> {
    let source = source.map(|source| source.parse::<SocketAddr>().unwrap());
    Ok(Some(Header { len, source }))
}

/// A version 2 header: `command` and `family` are the two bytes behind the signature.
fn v2(command: u8, family: u8, addresses: &[u8], values: &[u8]) -> Vec<u8> {
    let len = u16::try_from(addresses.len() + values.len()).unwrap();
    [
        SIGNATURE,
        &[command, family],
        &len.to_be_bytes(),
        addresses,
        values,
    ]
    .concat()
}

const TCP4: &[u8] = &[203, 0, 113, 7, 198, 51, 100, 1, 0xc8, 0x22, 0x01, 0xbb];
const TCP6: &[u8] = &[
    0x20, 0x01, 0x0d, 0xb8, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0x07, // 2001:db8::7
    0x20, 0x01, 0x0d, 0xb8, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0x01, // 2001:db8::1
    0xc8, 0x22, 0x01, 0xbb,
];

#[test]
fn version_1_names_the_source() {
    let line = b"PROXY TCP4 203.0.113.7 198.51.100.1 51234 443\r\n";
    assert_eq!(parse(line), header(line.len(), Some("203.0.113.7:51234")));
    let line = b"PROXY TCP6 2001:db8::7 2001:db8::1 51234 443\r\n";
    assert_eq!(parse(line), header(line.len(), Some("[2001:db8::7]:51234")));
    let line = b"PROXY TCP6 ::ffff:203.0.113.7 ::1 0 65535\r\n";
    assert_eq!(
        parse(line),
        header(line.len(), Some("[::ffff:203.0.113.7]:0"))
    );
    let longest = b"PROXY TCP6 ffff:ffff:ffff:ffff:ffff:ffff:ffff:ffff ffff:ffff:ffff:ffff:ffff:ffff:ffff:ffff 65535 65535\r\n";
    assert!(longest.len() < MAX_PREFIX_LEN);
    assert_eq!(
        parse(longest),
        header(
            longest.len(),
            Some("[ffff:ffff:ffff:ffff:ffff:ffff:ffff:ffff]:65535")
        )
    );
}

#[test]
fn version_1_takes_a_destination_of_the_other_family() {
    // nginx writes the address of the server as it is: `proxy_protocol on` in front of an IPv4 server for a client
    // on IPv6, and the reverse.
    let line = b"PROXY TCP6 2001:db8::7 192.0.2.1 51512 22\r\n";
    assert_eq!(parse(line), header(line.len(), Some("[2001:db8::7]:51512")));
    let line = b"PROXY TCP4 203.0.113.7 ::ffff:10.0.0.5 51234 443\r\n";
    assert_eq!(parse(line), header(line.len(), Some("203.0.113.7:51234")));
    let line = b"PROXY TCP4 203.0.113.7 2001:db8::1 51234 443\r\n";
    assert_eq!(parse(line), header(line.len(), Some("203.0.113.7:51234")));
}

#[test]
fn version_1_ends_where_its_line_ends() {
    let line = b"PROXY TCP4 203.0.113.7 198.51.100.1 51234 443\r\n";
    let with_request = [line, &b"GET / HTTP/1.1\r\nHost: a\r\n\r\n"[..]].concat();
    assert_eq!(
        parse(&with_request),
        header(line.len(), Some("203.0.113.7:51234"))
    );
}

#[test]
fn version_1_unknown_names_no_source() {
    assert_eq!(parse(b"PROXY UNKNOWN\r\n"), header(15, None));
    let line = b"PROXY UNKNOWN ffff:f...f:ffff ffff:f...f:ffff 65535 65535\r\n";
    assert_eq!(parse(line), header(line.len(), None));
    assert_eq!(
        parse(b"PROXY UNKNOWN \x00\xff anything\r\n"),
        header(27, None)
    );
}

#[test]
fn version_1_waits_for_its_line_feed() {
    let line = b"PROXY TCP4 203.0.113.7 198.51.100.1 51234 443\r\n";
    for len in 0..line.len() {
        assert_eq!(parse(&line[..len]), Ok(None), "{len} bytes");
    }
    let longest = [b"PROXY UNKNOWN ".as_slice(), &[b'a'; 91], b"\r\n"].concat();
    assert_eq!(longest.len(), 107);
    assert_eq!(parse(&longest[..106]), Ok(None));
    assert_eq!(parse(&longest), header(107, None));
}

#[test]
fn version_1_is_no_longer_than_107_bytes() {
    let too_long = [b"PROXY UNKNOWN ".as_slice(), &[b'a'; 92], b"\r\n"].concat();
    assert_eq!(parse(&too_long[..106]), Ok(None));
    assert_eq!(parse(&too_long[..107]), Err(Invalid));
    assert_eq!(parse(&too_long), Err(Invalid));
    assert_eq!(
        parse(&[b"PROXY ".as_slice(), &[b' '; 4096]].concat()),
        Err(Invalid)
    );
}

#[test]
fn version_1_is_exact() {
    for line in [
        // No CR, and a CR that ends no line.
        &b"PROXY TCP4 203.0.113.7 198.51.100.1 51234 443\n"[..],
        b"PROXY TCP4 203.0.113.7 198.51.100.1 51234 443\r\r\n",
        b"PROXY TCP4 203.0.113.7 198.51.100.1 51234\r443\r\n",
        // One space between the fields, and none around them.
        b"PROXY  TCP4 203.0.113.7 198.51.100.1 51234 443\r\n",
        b"PROXY TCP4  203.0.113.7 198.51.100.1 51234 443\r\n",
        b"PROXY TCP4 203.0.113.7 198.51.100.1 51234 443 \r\n",
        b"PROXY TCP4 203.0.113.7 198.51.100.1 51234  443\r\n",
        b"PROXY TCP4\t203.0.113.7 198.51.100.1 51234 443\r\n",
        // Every field.
        b"PROXY TCP4 203.0.113.7 198.51.100.1 51234\r\n",
        b"PROXY TCP4 203.0.113.7 198.51.100.1\r\n",
        b"PROXY TCP4 203.0.113.7\r\n",
        b"PROXY TCP4\r\n",
        b"PROXY \r\n",
        b"PROXY TCP4 203.0.113.7 198.51.100.1 51234 443 80\r\n",
        // The family of the source.
        b"PROXY TCP4 2001:db8::7 2001:db8::1 51234 443\r\n",
        b"PROXY TCP6 203.0.113.7 198.51.100.1 51234 443\r\n",
        b"PROXY TCP4 2001:db8::7 198.51.100.1 51234 443\r\n",
        b"PROXY TCP6 203.0.113.7 2001:db8::1 51234 443\r\n",
        b"PROXY TCP5 203.0.113.7 198.51.100.1 51234 443\r\n",
        b"PROXY tcp4 203.0.113.7 198.51.100.1 51234 443\r\n",
        b"PROXY UDP4 203.0.113.7 198.51.100.1 51234 443\r\n",
        b"PROXY UNKNOWNS\r\n",
        b"PROXY unknown\r\n",
        // Addresses.
        b"PROXY TCP4 203.0.113.256 198.51.100.1 51234 443\r\n",
        b"PROXY TCP4 203.0.113.07 198.51.100.1 51234 443\r\n",
        b"PROXY TCP4 203.0.113 198.51.100.1 51234 443\r\n",
        b"PROXY TCP4 203.0.113.7 198.51.100.1.2 51234 443\r\n",
        b"PROXY TCP4 localhost 198.51.100.1 51234 443\r\n",
        b"PROXY TCP6 2001:db8::7::1 2001:db8::1 51234 443\r\n",
        b"PROXY TCP6 2001:db8:7 2001:db8::1 51234 443\r\n",
        b"PROXY TCP6 [2001:db8::7] 2001:db8::1 51234 443\r\n",
        b"PROXY TCP6 fe80::1%eth0 2001:db8::1 51234 443\r\n",
        b"PROXY TCP6 2001:db8::12345 2001:db8::1 51234 443\r\n",
        // A destination that is no address.
        b"PROXY TCP4 203.0.113.7 198.51.100.256 51234 443\r\n",
        b"PROXY TCP4 203.0.113.7 198.51.100.01 51234 443\r\n",
        b"PROXY TCP4 203.0.113.7 localhost 51234 443\r\n",
        b"PROXY TCP6 2001:db8::7 2001:db8::1::2 51234 443\r\n",
        b"PROXY TCP6 2001:db8::7  51234 443\r\n",
        // Ports.
        b"PROXY TCP4 203.0.113.7 198.51.100.1 65536 443\r\n",
        b"PROXY TCP4 203.0.113.7 198.51.100.1 51234 65536\r\n",
        b"PROXY TCP4 203.0.113.7 198.51.100.1 051234 443\r\n",
        b"PROXY TCP4 203.0.113.7 198.51.100.1 00 443\r\n",
        b"PROXY TCP4 203.0.113.7 198.51.100.1 +80 443\r\n",
        b"PROXY TCP4 203.0.113.7 198.51.100.1 -1 443\r\n",
        b"PROXY TCP4 203.0.113.7 198.51.100.1 0x50 443\r\n",
        b"PROXY TCP4 203.0.113.7 198.51.100.1  443\r\n",
        b"PROXY TCP4 203.0.113.7 198.51.100.1 51234 \r\n",
        b"PROXY TCP4 203.0.113.7 198.51.100.1 51234 4294967296\r\n",
        // Not a header at all.
        b"PROXY\r\n",
        b"PROXYTCP4 203.0.113.7 198.51.100.1 51234 443\r\n",
        b"proxy TCP4 203.0.113.7 198.51.100.1 51234 443\r\n",
        b" PROXY TCP4 203.0.113.7 198.51.100.1 51234 443\r\n",
        b"\r\nPROXY TCP4 203.0.113.7 198.51.100.1 51234 443\r\n",
    ] {
        assert_eq!(parse(line), Err(Invalid), "{}", line.escape_ascii());
    }
}

#[test]
fn what_no_header_starts_with_is_refused_at_once() {
    for bytes in [
        &b"G"[..],
        b"GET / HTTP/1.1\r\n\r\n",
        b"PRI * HTTP/2.0\r\n\r\nSM\r\n\r\n",
        b"POST / HTTP/1.1\r\n",
        b"PROXZ",
        b"\x16\x03\x01\x02\x00\x01\x00\x01\xfc\x03\x03",
        b"\r\n\r\n\x01",
        b"\r\n\r\n\0\r\nQUIT\r",
        b"\n",
        b"\0",
    ] {
        assert_eq!(parse(bytes), Err(Invalid), "{}", bytes.escape_ascii());
    }
    assert_eq!(parse(b""), Ok(None));
    for len in 0..SIGNATURE.len() {
        assert_eq!(parse(&SIGNATURE[..len]), Ok(None), "{len} bytes");
    }
    for len in 0..6 {
        assert_eq!(parse(&b"PROXY "[..len]), Ok(None), "{len} bytes");
    }
}

#[test]
fn version_2_names_the_source() {
    assert_eq!(
        parse(&v2(0x21, 0x11, TCP4, b"")),
        header(28, Some("203.0.113.7:51234"))
    );
    assert_eq!(
        parse(&v2(0x21, 0x21, TCP6, b"")),
        header(52, Some("[2001:db8::7]:51234"))
    );
}

#[test]
fn version_2_counts_the_values_behind_its_addresses() {
    // An AWS VPC endpoint id, as a Network Load Balancer sends it.
    let values = [&[0xea, 0x00, 0x17, 0x01][..], b"vpce-08d2bf15fac5001c9"].concat();
    let bytes = v2(0x21, 0x11, TCP4, &values);
    assert_eq!(
        parse(&bytes),
        header(28 + values.len(), Some("203.0.113.7:51234"))
    );
    // Nothing behind the addresses is read, so a header is whole before its values have arrived.
    assert_eq!(
        parse(&bytes[..28]),
        header(28 + values.len(), Some("203.0.113.7:51234"))
    );
    let bytes = v2(0x21, 0x21, TCP6, &vec![0; 65535 - TCP6.len()]);
    assert_eq!(
        parse(&bytes[..52]),
        header(16 + 65535, Some("[2001:db8::7]:51234"))
    );
    assert!(52 <= MAX_PREFIX_LEN);
}

#[test]
fn version_2_waits_for_its_addresses() {
    for bytes in [v2(0x21, 0x11, TCP4, b"abc"), v2(0x21, 0x21, TCP6, b"abc")] {
        let whole = bytes.len() - 3;
        for len in 0..whole {
            assert_eq!(parse(&bytes[..len]), Ok(None), "{len} bytes");
        }
        assert!(parse(&bytes[..whole]).unwrap().is_some());
    }
}

#[test]
fn version_2_local_names_no_source() {
    assert_eq!(parse(&v2(0x20, 0x00, b"", b"")), header(16, None));
    // The family and the addresses of a LOCAL header are ignored, and its length is not.
    assert_eq!(parse(&v2(0x20, 0x11, TCP4, b"")), header(28, None));
    assert_eq!(parse(&v2(0x20, 0xff, b"", b"abc")), header(19, None));
    assert_eq!(
        parse(&v2(0x20, 0x00, b"", &[0; 300])[..16]),
        header(316, None)
    );
}

#[test]
fn version_2_names_no_source_that_is_not_tcp_over_ip() {
    let unix = [0u8; 216];
    for (family, addresses) in [
        (0x00, &b""[..]),
        (0x00, TCP4),
        (0x10, TCP4),
        (0x12, TCP4),
        (0x20, TCP6),
        (0x22, TCP6),
        (0x30, &unix[..]),
        (0x31, &unix[..]),
        (0x32, &unix[..]),
        // Without the addresses that the family has: they are not read.
        (0x12, &b""[..]),
        (0x31, &b""[..]),
    ] {
        assert_eq!(
            parse(&v2(0x21, family, addresses, b"")),
            header(16 + addresses.len(), None),
            "family and protocol {family:#04x}"
        );
    }
}

#[test]
fn version_2_is_exact() {
    for (command, family, addresses) in [
        // Versions.
        (0x11, 0x11, TCP4),
        (0x31, 0x11, TCP4),
        (0x01, 0x11, TCP4),
        (0xf1, 0x11, TCP4),
        // Commands.
        (0x22, 0x11, TCP4),
        (0x2f, 0x11, TCP4),
        // Families and protocols.
        (0x21, 0x41, TCP4),
        (0x21, 0xf1, TCP4),
        (0x21, 0x13, TCP4),
        (0x21, 0x1f, TCP4),
        (0x21, 0xff, TCP4),
        // Addresses that are shorter than those of the family.
        (0x21, 0x11, &TCP4[..11]),
        (0x21, 0x11, &b""[..]),
        (0x21, 0x21, TCP4),
        (0x21, 0x21, &TCP6[..35]),
    ] {
        assert_eq!(
            parse(&v2(command, family, addresses, b"")),
            Err(Invalid),
            "{command:#04x} {family:#04x} with {} bytes",
            addresses.len()
        );
    }
}

#[test]
fn every_start_of_a_header_is_incomplete_or_the_header() {
    let line = b"PROXY TCP6 2001:db8::7 2001:db8::1 51234 443\r\n".to_vec();
    for whole in [
        line,
        v2(0x21, 0x11, TCP4, b"abc"),
        v2(0x21, 0x21, TCP6, b""),
        v2(0x20, 0, b"", b""),
    ] {
        let expected = parse(&whole).unwrap().unwrap();
        for len in 0..=whole.len() {
            match parse(&whole[..len]) {
                Ok(None) => {}
                found => assert_eq!(found, Ok(Some(expected)), "{len} bytes"),
            }
        }
        // What follows the header changes nothing.
        let longer = [&whole[..], &[0xff; 200]].concat();
        assert_eq!(parse(&longer), Ok(Some(expected)));
    }
}
