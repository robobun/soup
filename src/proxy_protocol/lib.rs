//! The PROXY protocol, versions 1 and 2, without I/O: the header that a load balancer writes in front of a
//! connection to name the client it accepted. <https://www.haproxy.org/download/2.9/doc/proxy-protocol.txt>
#![forbid(unsafe_code)]
// Headers come from anywhere and a panic aborts the process.
#![deny(
    clippy::indexing_slicing,
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::unreachable
)]
#![warn(unused_must_use)]

use core::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};

use bun_core::strings;

/// What a version 2 header starts with. No version 1 header does, and no HTTP request or TLS record.
const V2_SIGNATURE: &[u8; 12] = b"\r\n\r\n\0\r\nQUIT\n";
/// The signature, the version and command, the family and protocol, and the length of what follows.
const V2_FIXED_LEN: usize = 16;
const V1_PREFIX: &[u8; 6] = b"PROXY ";
/// The longest version 1 header, with its CRLF.
const V1_MAX_LEN: usize = 107;

/// [`parse`] reads no byte behind this many. What a version 2 header has behind its addresses, it only counts.
pub const MAX_PREFIX_LEN: usize = V1_MAX_LEN;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Header {
    /// How many bytes of the connection the header is. A version 2 header can be longer than the bytes that
    /// [`parse`] saw: the values behind its addresses (TLVs) say nothing that is used here.
    pub len: usize,
    /// The client that the proxy accepted. `None` if the header names none: the proxy opened the connection
    /// itself, as for a health check, or the client is not on TCP over IPv4 or IPv6. The address to use is then
    /// the peer of the connection.
    pub source: Option<SocketAddr>,
}

/// The connection does not start with a PROXY protocol header.
#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
#[error("the connection does not start with a PROXY protocol header")]
pub struct Invalid;

/// The header that `bytes` start with, which are the first bytes of a connection. `Ok(None)`: more bytes have to
/// arrive before that is known.
pub fn parse(bytes: &[u8]) -> Result<Option<Header>, Invalid> {
    if bytes.starts_with(V2_SIGNATURE) {
        return parse_v2(bytes);
    }
    if bytes.starts_with(V1_PREFIX) {
        return parse_v1(bytes);
    }
    if V2_SIGNATURE.starts_with(bytes) || V1_PREFIX.starts_with(bytes) {
        return Ok(None);
    }
    Err(Invalid)
}

fn parse_v2(bytes: &[u8]) -> Result<Option<Header>, Invalid> {
    let Some((fixed, rest)) = bytes.split_first_chunk::<V2_FIXED_LEN>() else {
        return Ok(None);
    };
    let [
        ..,
        version_and_command,
        family_and_protocol,
        len_high,
        len_low,
    ] = *fixed;
    let len = V2_FIXED_LEN + usize::from(u16::from_be_bytes([len_high, len_low]));
    if version_and_command >> 4 != 2 {
        return Err(Invalid);
    }
    match version_and_command & 0x0f {
        // LOCAL: the family and the addresses are to be ignored.
        0 => return Ok(Some(Header { len, source: None })),
        // PROXY
        1 => {}
        _ => return Err(Invalid),
    }
    // Families: unspecified, IPv4, IPv6, Unix. Protocols: unspecified, stream, datagram.
    let (family, protocol) = (family_and_protocol >> 4, family_and_protocol & 0x0f);
    if family > 3 || protocol > 2 {
        return Err(Invalid);
    }
    let addresses_len = match (family, protocol) {
        (1, 1) => 4 + 4 + 2 + 2,
        (2, 1) => 16 + 16 + 2 + 2,
        _ => return Ok(Some(Header { len, source: None })),
    };
    if len < V2_FIXED_LEN + addresses_len {
        return Err(Invalid);
    }
    let Some(addresses) = rest.get(..addresses_len) else {
        return Ok(None);
    };
    let source = match *addresses {
        [a, b, c, d, _, _, _, _, port_high, port_low, _, _] => SocketAddr::new(
            IpAddr::V4(Ipv4Addr::new(a, b, c, d)),
            u16::from_be_bytes([port_high, port_low]),
        ),
        _ => {
            let (ip, rest) = addresses.split_first_chunk::<16>().ok_or(Invalid)?;
            let (_destination, ports) = rest.split_first_chunk::<16>().ok_or(Invalid)?;
            let port = ports.first_chunk::<2>().ok_or(Invalid)?;
            SocketAddr::new(IpAddr::V6(Ipv6Addr::from(*ip)), u16::from_be_bytes(*port))
        }
    };
    Ok(Some(Header {
        len,
        source: Some(source),
    }))
}

fn parse_v1(bytes: &[u8]) -> Result<Option<Header>, Invalid> {
    let head = bytes.get(..V1_MAX_LEN).unwrap_or(bytes);
    let Some(line_feed) = strings::index_of_char_usize(head, b'\n') else {
        return if head.len() < V1_MAX_LEN {
            Ok(None)
        } else {
            Err(Invalid)
        };
    };
    let line = head.get(..line_feed).ok_or(Invalid)?;
    let fields = line
        .strip_suffix(b"\r")
        .and_then(|line| line.strip_prefix(V1_PREFIX))
        .ok_or(Invalid)?;
    Ok(Some(Header {
        len: line_feed + 1,
        source: v1_source(fields)?,
    }))
}

/// `fields` is what a version 1 header has between `PROXY ` and its CRLF.
fn v1_source(fields: &[u8]) -> Result<Option<SocketAddr>, Invalid> {
    if let Some(ignored) = fields.strip_prefix(b"UNKNOWN") {
        return match ignored.first() {
            None | Some(b' ') => Ok(None),
            Some(_) => Err(Invalid),
        };
    }
    let (family, addresses) = strings::split_once_char(fields, b' ').ok_or(Invalid)?;
    let (source, rest) = strings::split_once_char(addresses, b' ').ok_or(Invalid)?;
    let (destination, ports) = strings::split_once_char(rest, b' ').ok_or(Invalid)?;
    let (source_port, destination_port) = strings::split_once_char(ports, b' ').ok_or(Invalid)?;
    let ip = match family {
        b"TCP4" => IpAddr::V4(v1_address(source)?),
        b"TCP6" => IpAddr::V6(v1_address(source)?),
        _ => return Err(Invalid),
    };
    // The destination is not used, and a proxy can reach a server of one family for a client of the other: nginx
    // names each address as it is. So it only has to be an address.
    v1_address::<IpAddr>(destination)?;
    v1_port(destination_port)?;
    Ok(Some(SocketAddr::new(ip, v1_port(source_port)?)))
}

fn v1_address<Address: core::str::FromStr>(text: &[u8]) -> Result<Address, Invalid> {
    core::str::from_utf8(text)
        .ok()
        .and_then(|text| text.parse::<Address>().ok())
        .ok_or(Invalid)
}

/// A decimal number up to 65535 that does not start with a zero it does not need.
fn v1_port(digits: &[u8]) -> Result<u16, Invalid> {
    let has_leading_zero = digits.len() > 1 && digits.first() == Some(&b'0');
    if digits.is_empty() || digits.len() > 5 || has_leading_zero {
        return Err(Invalid);
    }
    let mut port: u32 = 0;
    for digit in digits {
        if !digit.is_ascii_digit() {
            return Err(Invalid);
        }
        port = port * 10 + u32::from(digit - b'0');
    }
    u16::try_from(port).map_err(|_| Invalid)
}
