//! The app's side of the UDP picture relay (`workers/token/relay.js`).
//!
//! When the two apps cannot reach each other, both register with the relay
//! from the UDP socket their QUIC connection uses, and the watcher dials the
//! relay instead of the sharer. QUIC still runs end to end: the relay copies
//! encrypted packets, and the watcher still pins the sharer's certificate.
//!
//! Register: `YRLY` 0x01 role ticket. Answer: `YRLY` 0x02.

use std::net::{SocketAddr, ToSocketAddrs, UdpSocket};
use std::sync::Mutex;
use std::time::{Duration, Instant};

const MAGIC: &[u8; 4] = b"YRLY";
const BIND: u8 = 1;
const BOUND: u8 = 2;
pub const SHARER: u8 = b'h';
pub const WATCHER: u8 = b'w';
/// The relay forgets an app after a minute without packets. A watcher whose
/// picture goes direct, or a sharer nobody has dialed yet, sends nothing to
/// it, so the registration is repeated.
const REFRESH: Duration = Duration::from_secs(15);
const REGISTER_BUDGET: Duration = Duration::from_millis(800);

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RelayPass {
    pub addr: SocketAddr,
    pub ticket: String,
}

static PASS: Mutex<Option<RelayPass>> = Mutex::new(None);

/// The relay address and ticket from `/token` for the call being joined.
/// Either missing turns the relay off for this call.
pub fn set_pass(addr: Option<&str>, ticket: Option<&str>) {
    let pass = match (addr, ticket) {
        (Some(addr), Some(ticket)) if !addr.is_empty() && !ticket.is_empty() => addr
            .to_socket_addrs()
            .ok()
            .and_then(|mut found| found.find(SocketAddr::is_ipv4))
            .map(|addr| RelayPass {
                addr,
                ticket: ticket.to_string(),
            }),
        _ => None,
    };
    if let Ok(mut slot) = PASS.lock() {
        *slot = pass;
    }
}

pub fn pass() -> Option<RelayPass> {
    PASS.lock().ok().and_then(|slot| slot.clone())
}

fn bind_packet(role: u8, ticket: &str) -> Vec<u8> {
    let mut packet = Vec::with_capacity(6 + ticket.len());
    packet.extend_from_slice(MAGIC);
    packet.push(BIND);
    packet.push(role);
    packet.extend_from_slice(ticket.as_bytes());
    packet
}

fn is_bound(packet: &[u8]) -> bool {
    packet.len() == 5 && &packet[..4] == MAGIC && packet[4] == BOUND
}

/// Registers this socket and waits for the relay to answer. Runs before QUIC
/// takes the socket, so the answer is read here. Other packets that arrive
/// meanwhile are dropped, the same way the punch drains them.
pub fn register(socket: &UdpSocket, pass: &RelayPass, role: u8) -> bool {
    let previous = socket.read_timeout().ok().flatten();
    socket.set_read_timeout(Some(Duration::from_millis(150))).ok();
    let packet = bind_packet(role, &pass.ticket);
    let deadline = Instant::now() + REGISTER_BUDGET;
    let mut buf = [0u8; 64];
    let mut bound = false;
    'attempts: while Instant::now() < deadline {
        crate::dual::send_to(socket, &packet, pass.addr).ok();
        let wait_until = Instant::now() + Duration::from_millis(150);
        while Instant::now() < wait_until {
            match socket.recv_from(&mut buf) {
                Ok((size, from)) if crate::dual::plain(from) == pass.addr && is_bound(&buf[..size]) => {
                    bound = true;
                    break 'attempts;
                }
                Ok(_) => {}
                Err(_) => break,
            }
        }
    }
    socket.set_read_timeout(previous).ok();
    bound
}

/// Keeps the registration alive while QUIC owns the socket. The relay's
/// answers go to QUIC, which drops them as packets it cannot parse.
pub struct Keeper {
    task: tokio::task::JoinHandle<()>,
}

impl Drop for Keeper {
    fn drop(&mut self) {
        self.task.abort();
    }
}

pub fn keep(socket: &UdpSocket, pass: RelayPass, role: u8) -> Option<Keeper> {
    let clone = socket.try_clone().ok()?;
    let packet = bind_packet(role, &pass.ticket);
    let task = tokio::spawn(async move {
        loop {
            tokio::time::sleep(REFRESH).await;
            // The socket is non-blocking once QUIC has it; a full buffer just
            // skips this refresh.
            let _ = crate::dual::send_to(&clone, &packet, pass.addr);
        }
    });
    Some(Keeper { task })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_registration_carries_the_role_and_ticket() {
        let packet = bind_packet(SHARER, "v1.room.alice.9.mac");
        assert_eq!(&packet[..4], b"YRLY");
        assert_eq!(packet[4], 1);
        assert_eq!(packet[5], b'h');
        assert_eq!(&packet[6..], b"v1.room.alice.9.mac");
        assert!(is_bound(b"YRLY\x02"));
        assert!(!is_bound(b"YRLY\x01"));
    }

    #[test]
    fn a_relay_that_answers_registers_and_one_that_does_not_gives_up() {
        let relay = UdpSocket::bind("127.0.0.1:0").unwrap();
        let pass = RelayPass {
            addr: relay.local_addr().unwrap(),
            ticket: "t".to_string(),
        };
        let echo = relay.try_clone().unwrap();
        let answer = std::thread::spawn(move || {
            let mut buf = [0u8; 64];
            let (size, from) = echo.recv_from(&mut buf).unwrap();
            assert_eq!(&buf[..size], bind_packet(WATCHER, "t").as_slice());
            echo.send_to(b"YRLY\x02", from).unwrap();
        });
        let socket = UdpSocket::bind("127.0.0.1:0").unwrap();
        assert!(register(&socket, &pass, WATCHER));
        answer.join().unwrap();

        let silent = UdpSocket::bind("127.0.0.1:0").unwrap();
        let nobody = RelayPass {
            addr: silent.local_addr().unwrap(),
            ticket: "t".to_string(),
        };
        let started = Instant::now();
        assert!(!register(&socket, &nobody, WATCHER));
        assert!(started.elapsed() < Duration::from_secs(2));
    }

    #[test]
    fn a_missing_address_or_ticket_turns_the_relay_off() {
        set_pass(Some("127.0.0.1:3479"), None);
        assert_eq!(pass(), None);
        set_pass(Some("127.0.0.1:3479"), Some("t"));
        assert_eq!(pass().unwrap().addr, "127.0.0.1:3479".parse().unwrap());
        set_pass(None, None);
        assert_eq!(pass(), None);
    }
}
