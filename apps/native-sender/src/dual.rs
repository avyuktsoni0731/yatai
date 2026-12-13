//! One UDP socket for IPv4 and IPv6.
//!
//! The direct picture path binds `[::]:0` with IPv6-only switched off, so the
//! same socket (and the one QUIC endpoint on it) reaches IPv4 and IPv6 peers.
//! On such a socket an IPv4 peer is written as `::ffff:a.b.c.d`. Plain sends
//! go through [`send_to`], and addresses read from the socket go through
//! [`plain`] before they are compared with addresses from a card.

use std::net::{IpAddr, Ipv6Addr, SocketAddr, UdpSocket};

/// A socket for both families, or IPv4 only where IPv6 is switched off.
pub fn bind() -> std::io::Result<UdpSocket> {
    match bind_dual() {
        Ok(socket) => Ok(socket),
        Err(_) => UdpSocket::bind("0.0.0.0:0"),
    }
}

fn bind_dual() -> std::io::Result<UdpSocket> {
    use socket2::{Domain, Protocol, Socket, Type};
    let socket = Socket::new(Domain::IPV6, Type::DGRAM, Some(Protocol::UDP))?;
    socket.set_only_v6(false)?;
    socket.bind(&SocketAddr::new(IpAddr::V6(Ipv6Addr::UNSPECIFIED), 0).into())?;
    Ok(socket.into())
}

/// The socket carries IPv6, and so needs IPv4 peers written as mapped.
pub fn is_dual(socket: &UdpSocket) -> bool {
    socket.local_addr().map(|addr| addr.is_ipv6()).unwrap_or(false)
}

/// `addr` in the form this socket sends to.
pub fn for_socket(socket: &UdpSocket, addr: SocketAddr) -> SocketAddr {
    match addr {
        SocketAddr::V4(v4) if is_dual(socket) => {
            SocketAddr::new(IpAddr::V6(v4.ip().to_ipv6_mapped()), v4.port())
        }
        other => other,
    }
}

/// Sends to an IPv4 or IPv6 peer, whatever family the socket is.
pub fn send_to(socket: &UdpSocket, buf: &[u8], addr: SocketAddr) -> std::io::Result<usize> {
    socket.send_to(buf, for_socket(socket, addr))
}

/// An address as a card writes it: `::ffff:a.b.c.d` back to `a.b.c.d`.
pub fn plain(addr: SocketAddr) -> SocketAddr {
    match addr {
        SocketAddr::V6(v6) => match v6.ip().to_ipv4_mapped() {
            Some(v4) => SocketAddr::new(IpAddr::V4(v4), v6.port()),
            None => addr,
        },
        other => other,
    }
}

/// A public IPv6 address another network can reach: global unicast,
/// 2000::/3. Link-local, unique-local and loopback addresses are not.
pub fn is_global_v6(ip: &Ipv6Addr) -> bool {
    (ip.segments()[0] & 0xe000) == 0x2000
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn one_socket_reaches_ipv4_and_ipv6_peers() {
        let socket = bind().unwrap();
        let v4_peer = UdpSocket::bind("127.0.0.1:0").unwrap();
        v4_peer.set_read_timeout(Some(std::time::Duration::from_secs(2))).unwrap();
        send_to(&socket, b"four", v4_peer.local_addr().unwrap()).unwrap();
        let mut buf = [0u8; 8];
        let (size, from) = v4_peer.recv_from(&mut buf).unwrap();
        assert_eq!(&buf[..size], b"four");
        // The reply comes back mapped on a dual socket and plain() undoes it.
        v4_peer.send_to(b"back", from).unwrap();
        socket.set_read_timeout(Some(std::time::Duration::from_secs(2))).unwrap();
        let (_, back_from) = socket.recv_from(&mut buf).unwrap();
        assert_eq!(plain(back_from), v4_peer.local_addr().unwrap());
        if is_dual(&socket) {
            if let Ok(v6_peer) = UdpSocket::bind("[::1]:0") {
                v6_peer.set_read_timeout(Some(std::time::Duration::from_secs(2))).unwrap();
                send_to(&socket, b"six", v6_peer.local_addr().unwrap()).unwrap();
                let (size, _) = v6_peer.recv_from(&mut buf).unwrap();
                assert_eq!(&buf[..size], b"six");
            }
        }
    }

    #[test]
    fn global_ipv6_is_told_apart() {
        assert!(is_global_v6(&"2401:4900:8856:497f::1".parse().unwrap()));
        assert!(!is_global_v6(&"fe80::1".parse().unwrap()));
        assert!(!is_global_v6(&"fd00::1".parse().unwrap()));
        assert!(!is_global_v6(&"::1".parse().unwrap()));
        assert!(!is_global_v6(&"::ffff:10.0.0.1".parse().unwrap()));
    }
}
