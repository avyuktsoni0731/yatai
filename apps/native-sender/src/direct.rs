//! Direct picture path. A public STUN server tells each app its own public
//! address. The apps exchange that address over the LiveKit data channel, punch
//! a UDP mapping, then carry the existing picture bytes on a reliable stream.
//! The video does not go through a server when the punch works.
//!
//! When the punch does not open, the picture bytes are not copied through the
//! room. The sender drains its local pipe and tells the watcher, on
//! [`MEDIA_TOPIC`], to subscribe to the screen track instead. That track is
//! lossy, so a late frame can be dropped without holding the desktop audio.

use anyhow::{bail, Context, Result};
use livekit::prelude::*;
use rustls::pki_types::{CertificateDer, PrivateKeyDer, PrivatePkcs8KeyDer};
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr, UdpSocket};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::sync::mpsc::UnboundedReceiver;

pub const TOPIC: &str = "picture-direct";
/// Picture bytes when the two computers cannot punch a direct path.
/// Older builds still send this. A current build uses [`MEDIA_TOPIC`] and the
/// screen track instead.
pub const ROOM_TOPIC: &str = "picture-room";
/// One small word, `room` or `direct`, telling the watcher which picture to show.
pub const MEDIA_TOPIC: &str = "picture-media";
pub const MEDIA_ROOM: &[u8] = b"room";
pub const MEDIA_DIRECT: &[u8] = b"direct";

const COOKIE: u32 = 0x2112_A442;
const PUNCH: &[u8] = b"dcmax-punch";

#[derive(serde::Serialize, serde::Deserialize)]
struct Card {
    id: String,
    /// "host" publishes the picture. "watch" receives it. Empty means an older app.
    #[serde(default)]
    role: String,
    #[serde(default)]
    addr: String,
    #[serde(default)]
    addrs: Vec<String>,
    cert: String,
    /// The sharer is registered with the picture relay and can be dialed
    /// through it. Older apps leave it out.
    #[serde(default)]
    relay: bool,
}

impl Card {
    fn targets(&self) -> Vec<SocketAddr> {
        let mut out: Vec<SocketAddr> = self.addrs.iter().filter_map(|item| item.parse().ok()).collect();
        if let Ok(one) = self.addr.parse() {
            if !out.contains(&one) {
                out.push(one);
            }
        }
        out.sort_by_key(rank);
        out.dedup();
        out
    }
}

struct Identity {
    cert: Vec<u8>,
    key: Vec<u8>,
}

/// Sender side. Returns a local address the picture sender should connect to.
/// The other app's bytes are copied onto that connection.
pub async fn host(
    participant: LocalParticipant,
    identity: &str,
    incoming: UnboundedReceiver<Vec<u8>>,
    room_media: Arc<AtomicBool>,
) -> Result<SocketAddr> {
    let (socket, candidates) = tokio::task::spawn_blocking(prepare)
        .await
        .context("address lookup")??;
    let mine = make_cert()?;
    log_line(&format!("picture direct: this app is at {}", join_addrs(&candidates)));
    let (socket, relay) = register_owned(socket, crate::relayed::SHARER).await;
    let keeper = relay
        .as_ref()
        .and_then(|pass| crate::relayed::keep(&socket, pass.clone(), crate::relayed::SHARER));
    // A second handle on the QUIC socket, to punch toward the watcher.
    let puncher = socket.try_clone().ok();
    let endpoint = server_endpoint(socket, &mine)?;
    log_line("picture direct: listening");
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
    let local = listener.local_addr()?;
    let card = Card {
        id: identity.to_string(),
        role: "host".to_string(),
        addr: candidates.first().map(|addr| addr.to_string()).unwrap_or_default(),
        addrs: candidates.iter().map(|addr| addr.to_string()).collect(),
        cert: hex(&mine.cert),
        relay: relay.is_some(),
    };
    let payload = serde_json::to_vec(&card)?;
    let (alive_tx, alive_rx) = tokio::sync::watch::channel(true);
    let (announce_tx, announce_rx) = tokio::sync::watch::channel(true);
    let announcer = participant.clone();
    let me = identity.to_string();
    tokio::spawn(async move {
        let mut incoming = incoming;
        let announce_rx = announce_rx;
        let mut punched: Option<(Vec<SocketAddr>, tokio::time::Instant)> = None;
        let mut tick = tokio::time::interval(Duration::from_secs(1));
        loop {
            tokio::select! {
                _ = tick.tick() => {
                    if !*announce_rx.borrow() {
                        continue;
                    }
                    let _ = announcer
                        .publish_data(DataPacket {
                            payload: payload.clone(),
                            topic: Some(TOPIC.to_string()),
                            reliable: true,
                            destination_identities: Vec::new(),
                        })
                        .await;
                }
                message = incoming.recv() => {
                    let Some(message) = message else {
                        let _ = alive_tx.send(false);
                        break;
                    };
                    // The watcher's card: send toward its addresses too, so
                    // this side's NAT or IPv6 firewall lets its dial in.
                    let Ok(card) = serde_json::from_slice::<Card>(&message) else { continue };
                    if card.role != "watch" || card.id == me {
                        continue;
                    }
                    let targets = card.targets();
                    let fresh = match &punched {
                        Some((last, at)) => *last != targets || at.elapsed() >= Duration::from_secs(5),
                        None => true,
                    };
                    if fresh && !targets.is_empty() {
                        if let Some(socket) = puncher.as_ref().and_then(|s| s.try_clone().ok()) {
                            log_line(&format!("picture direct: punching toward {}", join_addrs(&targets)));
                            tokio::spawn(punch_back(socket, targets.clone()));
                        }
                        punched = Some((targets, tokio::time::Instant::now()));
                    }
                }
            }
        }
    });
    tokio::spawn(async move {
        // Dialing through the relay starts a little after the direct tries,
        // so the sharer waits longer before giving the picture to the room.
        let wait = if relay.is_some() { RELAY_WAIT } else { DIRECT_WAIT };
        serve(endpoint, listener, alive_rx, announce_tx, participant, room_media, wait).await;
        drop(keeper);
    });
    Ok(local)
}

/// Watch side. Joins the room for the address exchange, then feeds the picture
/// into the local playback listener.
pub async fn join_watch(config: crate::config::AppConfig, playback: SocketAddr) -> Result<()> {
    let http = reqwest::Client::new();
    api_health(&http, &config).await?;
    let token = crate::api::fetch_token(
        &http,
        &config.api_base_url,
        &config.room_name,
        &config.identity,
        &config.client_type,
        config.invite.as_deref(),
        None,
    )
    .await?;
    let mut options = RoomOptions::default();
    options.auto_subscribe = false;
    let (room, mut events) = Room::connect(&token.url, &token.token, options)
        .await
        .context("LiveKit room connect failed")?;
    let (tx, incoming) = tokio::sync::mpsc::unbounded_channel();
    let (room_tx, room_rx) = tokio::sync::mpsc::unbounded_channel();
    let room_playback = playback;
    tokio::spawn(async move {
        play_room(room_rx, room_playback, Arc::new(AtomicBool::new(false))).await;
    });
    tokio::spawn(async move {
        while let Some(event) = events.recv().await {
            if let RoomEvent::DataReceived { payload, topic, participant, .. } = event {
                if topic.as_deref() == Some(TOPIC) {
                    let _ = tx.send(payload.to_vec());
                } else if topic.as_deref() == Some(ROOM_TOPIC) {
                    let from = participant
                        .as_ref()
                        .map(|person| person.identity().to_string())
                        .unwrap_or_default();
                    let _ = room_tx.send((from, payload.to_vec()));
                }
            }
        }
    });
    let participant = room.local_participant();
    follow(participant, &config.identity, incoming, playback).await
}

/// Watch side on a room that is already connected. `playback` is the local
/// picture listener. A host card from the same identity is ignored, so this
/// can run beside [`host`] in one process.
pub async fn follow(
    participant: LocalParticipant,
    identity: &str,
    mut incoming: UnboundedReceiver<Vec<u8>>,
    playback: SocketAddr,
) -> Result<()> {
    let (socket, candidates) = tokio::task::spawn_blocking(prepare)
        .await
        .context("address lookup")??;
    log_line(&format!("picture direct: this app is at {}", join_addrs(&candidates)));
    let card = Card {
        id: identity.to_string(),
        role: "watch".to_string(),
        addr: candidates.first().map(|addr| addr.to_string()).unwrap_or_default(),
        addrs: candidates.iter().map(|addr| addr.to_string()).collect(),
        cert: String::new(),
        relay: false,
    };
    let peer = exchange(&participant, &card, &mut incoming, true).await?;
    // The sharer may have started after this card's last repeat. Send it once
    // more so the sharer punches toward these addresses while this side dials.
    let _ = participant
        .publish_data(DataPacket {
            payload: serde_json::to_vec(&card)?,
            topic: Some(TOPIC.to_string()),
            reliable: true,
            destination_identities: Vec::new(),
        })
        .await;
    let targets = peer.targets();
    let expected = unhex(&peer.cert)?;
    log_line(&format!("picture direct: other app is at {}", join_addrs(&targets)));
    let (socket, reached) = punch_owned(socket, targets.clone()).await?;
    if !reached.is_empty() {
        log_line(&format!("picture direct: reached {}", join_addrs(&reached)));
    }
    let (socket, relay) = if peer.relay {
        register_owned(socket, crate::relayed::WATCHER).await
    } else {
        (socket, None)
    };
    let _keeper = relay
        .as_ref()
        .and_then(|pass| crate::relayed::keep(&socket, pass.clone(), crate::relayed::WATCHER));
    let endpoint = client_endpoint(socket, expected)?;
    // Open the stream before touching playback. A direct attempt that never
    // produces a stream must not sit on the player the room path needs.
    let (connection, send, recv) = open_any(
        &endpoint,
        dial_order(&reached, &targets),
        relay.map(|pass| pass.addr),
    )
    .await?;
    let local = tokio::net::TcpStream::connect(playback)
        .await
        .context("picture direct: playback pipe")?;
    let per_frame = crate::frames::negotiated(&connection);
    log_line(if per_frame {
        "picture direct: picture stream open, one stream per frame"
    } else {
        "picture direct: picture stream open"
    });
    // The host repeats its card once a second while it is sharing. When those
    // cards stop and the link has gone quiet too, this picture is over.
    // Closing here lets the watcher drop the frozen frame and accept the next
    // share without leaving the room. A sharer that stops on purpose closes
    // the connection itself; this is for one that vanished. The cards come
    // through the LiveKit server, so they can be late while the picture is
    // fine, and a hotspot can go silent for seconds and come back: closing
    // after 2.5 s of quiet turned such a pause into a dropped share.
    let mut last_host = tokio::time::Instant::now();
    let mut told_late = false;
    let mut probe = tokio::time::interval(LINK_PROBE);
    let mut seen_datagrams = connection.stats().udp_rx.datagrams;
    let mut link_moved = tokio::time::Instant::now();
    let mut silent_from: Option<tokio::time::Instant> = None;
    let frames_connection = connection.clone();
    let mut bridge_task = tokio::spawn(async move {
        if per_frame {
            crate::frames::receive(local, frames_connection, send, recv).await;
        } else {
            bridge(local, send, recv, None).await;
        }
    });
    loop {
        tokio::select! {
            finished = &mut bridge_task => {
                if let Err(err) = finished {
                    log_line(&format!("picture direct: picture task stopped ({err})"));
                }
                break;
            }
            message = incoming.recv() => {
                let Some(message) = message else { break };
                if let Ok(card) = serde_json::from_slice::<Card>(&message) {
                    if card.role == "host" && card.id != identity {
                        last_host = tokio::time::Instant::now();
                    }
                }
            }
            _ = probe.tick() => {
                let now = tokio::time::Instant::now();
                let datagrams = connection.stats().udp_rx.datagrams;
                if datagrams.saturating_sub(seen_datagrams) >= LIVE_DATAGRAMS {
                    if let Some(from) = silent_from.take() {
                        log_line(&format!(
                            "picture direct: the link was silent for {} ms, the picture is back",
                            now.duration_since(from).as_millis()
                        ));
                    }
                    link_moved = now;
                } else if silent_from.is_none() && now.duration_since(link_moved) >= LINK_QUIET {
                    silent_from = Some(link_moved);
                    log_line("picture direct: nothing has arrived from the sharer for a second");
                }
                seen_datagrams = datagrams;
                let cards_late = now.duration_since(last_host) >= HOST_SILENCE;
                if cards_late && now.duration_since(link_moved) >= LINK_SILENCE {
                    log_line("picture direct: no cards and no picture, the share is over");
                    connection.close(0u32.into(), b"share ended");
                    break;
                }
                if cards_late && silent_from.is_none() && !told_late {
                    told_late = true;
                    log_line("picture direct: the sharer's cards are late, the picture is still arriving");
                }
            }
        }
    }
    connection.close(0u32.into(), b"share ended");
    bridge_task.abort();
    Ok(())
}

async fn api_health(http: &reqwest::Client, config: &crate::config::AppConfig) -> Result<()> {
    crate::api::health_check(http, &config.api_base_url)
        .await
        .context("token service is not reachable")
}

async fn exchange(
    participant: &LocalParticipant,
    me: &Card,
    incoming: &mut UnboundedReceiver<Vec<u8>>,
    want_cert: bool,
) -> Result<Card> {
    let deadline = tokio::time::Instant::now() + Duration::from_secs(60);
    loop {
        if tokio::time::Instant::now() >= deadline {
            bail!("the other app did not answer. It needs --picture-direct in the same room");
        }
        let _ = participant
            .publish_data(DataPacket {
                payload: serde_json::to_vec(me)?,
                topic: Some(TOPIC.to_string()),
                reliable: true,
                destination_identities: Vec::new(),
            })
            .await;
        tokio::select! {
            _ = tokio::time::sleep(Duration::from_secs(1)) => {}
            message = incoming.recv() => {
                let Some(message) = message else {
                    bail!("the room closed before the other app answered");
                };
                let Ok(card) = serde_json::from_slice::<Card>(&message) else {
                    continue;
                };
                if card.id == me.id || card.targets().is_empty() {
                    continue;
                }
                if !me.role.is_empty() && card.role == me.role {
                    continue;
                }
                if want_cert && card.cert.is_empty() {
                    continue;
                }
                return Ok(card);
            }
        }
    }
}

async fn punch_owned(socket: UdpSocket, peers: Vec<SocketAddr>) -> Result<(UdpSocket, Vec<SocketAddr>)> {
    tokio::task::spawn_blocking(move || {
        let reached = punch(&socket, &peers);
        Ok((socket, reached))
    })
    .await
    .context("punch task")?
}

/// The sharer's half of the punch: a short burst toward the watcher, from the
/// QUIC socket. The socket is non-blocking once QUIC owns it; a full buffer
/// just drops a packet.
async fn punch_back(socket: UdpSocket, peers: Vec<SocketAddr>) {
    for _ in 0..10 {
        for peer in &peers {
            crate::dual::send_to(&socket, PUNCH, *peer).ok();
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
}

fn punch(socket: &UdpSocket, peers: &[SocketAddr]) -> Vec<SocketAddr> {
    socket
        .set_read_timeout(Some(Duration::from_millis(100)))
        .ok();
    let mut reached = Vec::new();
    for _ in 0..8 {
        for peer in peers {
            crate::dual::send_to(socket, PUNCH, *peer).ok();
        }
        let mut buf = [0u8; 64];
        if let Ok((size, from)) = socket.recv_from(&mut buf) {
            let from = crate::dual::plain(from);
            if &buf[..size] == PUNCH && !reached.contains(&from) {
                reached.push(from);
            }
        }
    }
    for peer in &reached {
        for _ in 0..4 {
            crate::dual::send_to(socket, PUNCH, *peer).ok();
        }
    }
    socket.set_nonblocking(true).ok();
    let mut buf = [0u8; 1500];
    while socket.recv_from(&mut buf).is_ok() {}
    socket.set_nonblocking(false).ok();
    reached
}

fn dial_order(reached: &[SocketAddr], targets: &[SocketAddr]) -> Vec<SocketAddr> {
    let mut order = reached.to_vec();
    order.extend(targets.iter().copied());
    order.sort_by_key(|addr| (rank(addr), !reached.contains(addr)));
    order.dedup();
    order
}

async fn connect_with_retry(
    endpoint: &quinn::Endpoint,
    peer: SocketAddr,
    budget: Duration,
) -> Result<quinn::Connection> {
    let deadline = tokio::time::Instant::now() + budget;
    loop {
        let connecting = endpoint
            .connect(peer, "dcmax")
            .context("picture direct: connect")?;
        match tokio::time::timeout(Duration::from_secs(2), connecting).await {
            Ok(Ok(connection)) => return Ok(connection),
            Ok(Err(err)) if tokio::time::Instant::now() < deadline => {
                log_line(&format!("picture direct: handshake retry ({err})"));
                tokio::time::sleep(Duration::from_millis(200)).await;
            }
            Ok(Err(err)) => return Err(err).context("picture direct: handshake failed"),
            Err(_) => return Err(anyhow::anyhow!("picture direct: {peer} timed out")),
        }
    }
}

const DIRECT_WAIT: Duration = Duration::from_secs(4);
/// How long the sharer waits for a watcher when the relay is on.
const RELAY_WAIT: Duration = Duration::from_secs(7);
/// The direct addresses get this long on their own before the relay is
/// dialed too. A direct link is shorter and costs the relay nothing.
const RELAY_HEAD_START: Duration = Duration::from_millis(1500);
/// A connection is only the picture once the sharer opens its stream on it.
const STREAM_WAIT: Duration = Duration::from_secs(8);
/// Each further address of the sharer is dialed this much later, so a LAN
/// address that answers at once wins before a slower path is tried.
const DIAL_STEP: Duration = Duration::from_millis(150);
/// How long one address gets. The sharer waits DIRECT_WAIT in all.
const DIAL_BUDGET: Duration = Duration::from_secs(3);
/// The sharer's cards count as late after this long.
const HOST_SILENCE: Duration = Duration::from_millis(2500);
/// Late cards and a link this quiet end the share.
const LINK_SILENCE: Duration = Duration::from_secs(10);
/// The watcher looks at the link this often.
const LINK_PROBE: Duration = Duration::from_millis(500);
/// Datagrams in one LINK_PROBE that mean the picture is still coming. A live
/// share carries about 25 audio packets in that time even on a still screen;
/// keep-alives are one every 5 s.
const LIVE_DATAGRAMS: u64 = 3;
/// A link quiet this long is logged, and again when it comes back.
const LINK_QUIET: Duration = Duration::from_secs(1);

/// Registers the socket with the picture relay when this call has a pass.
async fn register_owned(socket: UdpSocket, role: u8) -> (UdpSocket, Option<crate::relayed::RelayPass>) {
    let Some(pass) = crate::relayed::pass() else {
        return (socket, None);
    };
    let attempt = tokio::task::spawn_blocking(move || {
        let bound = crate::relayed::register(&socket, &pass, role);
        (socket, bound.then_some(pass))
    })
    .await;
    match attempt {
        Ok((socket, Some(pass))) => {
            log_line(&format!("picture direct: relay ready at {}", pass.addr));
            (socket, Some(pass))
        }
        Ok((socket, None)) => {
            log_line("picture direct: the relay did not answer");
            (socket, None)
        }
        Err(err) => panic!("relay registration task failed: {err}"),
    }
}

/// Dials every address of the sharer at once, the likeliest first by a short
/// step, and after a head start the relay too. Trying them one after another
/// spent two seconds on each dead address (another network's LAN, ZeroTier),
/// so on a hotspot the working one came after the sharer had given up.
/// Several may connect; the sharer opens the picture stream on only one, and
/// that one wins. The rest are dropped, which closes them.
async fn open_any(
    endpoint: &quinn::Endpoint,
    peers: Vec<SocketAddr>,
    relay: Option<SocketAddr>,
) -> Result<(quinn::Connection, quinn::SendStream, quinn::RecvStream)> {
    if peers.is_empty() && relay.is_none() {
        bail!("the other app did not share an address");
    }
    let (tx, mut rx) = tokio::sync::mpsc::channel(4);
    let mut tasks = Vec::new();
    let dials = peers
        .into_iter()
        .enumerate()
        .map(|(index, peer)| (peer, DIAL_STEP * index as u32, false))
        .chain(relay.map(|relay| (relay, RELAY_HEAD_START, true)));
    for (peer, delay, via_relay) in dials {
        let endpoint = endpoint.clone();
        let tx = tx.clone();
        tasks.push(tokio::spawn(async move {
            tokio::time::sleep(delay).await;
            let what = if via_relay { "the relay at " } else { "" };
            log_line(&format!("picture direct: trying {what}{peer}"));
            let budget = if via_relay { Duration::from_secs(4) } else { DIAL_BUDGET };
            let connection = match connect_with_retry(&endpoint, peer, budget).await {
                Ok(connection) => connection,
                Err(err) => {
                    log_line(&format!("picture direct: {what}{peer} did not connect ({err:#})"));
                    return;
                }
            };
            log_line(&format!("picture direct: connected via {what}{peer}"));
            if let Ok(Ok((send, recv))) = tokio::time::timeout(STREAM_WAIT, connection.accept_bi()).await {
                let _ = tx.send((connection, send, recv, via_relay)).await;
            }
        }));
    }
    drop(tx);
    let first = rx.recv().await;
    for task in &tasks {
        task.abort();
    }
    let Some((connection, send, recv, via_relay)) = first else {
        bail!("picture direct: no address of the other app connected");
    };
    if via_relay {
        log_line("picture direct: connected through the relay");
    }
    Ok((connection, send, recv))
}
const ROOM_START: u8 = 1;
const ROOM_MORE: u8 = 0;
const ROOM_END: u8 = 2;
const HOLD_CAP: usize = 8 * 1024 * 1024;
const FRAME_HEADER: usize = 28;
const FRAME_MAGIC: u32 = 0x4443_4D58;
const FRAME_FLAG_KEY: u8 = 0x01;
const FRAME_FLAG_AUDIO: u8 = 0x02;

enum Choice {
    Direct {
        connection: quinn::Connection,
        send: quinn::SendStream,
        recv: quinn::RecvStream,
        tcp: tokio::net::TcpStream,
        prelude: Vec<u8>,
    },
    Room {
        tcp: tokio::net::TcpStream,
        prelude: Vec<u8>,
    },
    Stop,
}

async fn serve(
    endpoint: quinn::Endpoint,
    listener: tokio::net::TcpListener,
    mut alive: tokio::sync::watch::Receiver<bool>,
    announce: tokio::sync::watch::Sender<bool>,
    participant: LocalParticipant,
    room_media: Arc<AtomicBool>,
    wait: Duration,
) {
    loop {
        if !*alive.borrow() {
            break;
        }
        let accepted = tokio::select! {
            changed = alive.changed() => {
                if changed.is_err() || !*alive.borrow() {
                    break;
                }
                continue;
            }
            accepted = listener.accept() => accepted,
        };
        let Ok((tcp, _)) = accepted else {
            break;
        };
        match choose(&endpoint, tcp, &mut alive, wait).await {
            Choice::Direct {
                connection,
                mut send,
                recv,
                tcp,
                prelude,
            } => {
                let per_frame = crate::frames::negotiated(&connection);
                // Which of the knocking addresses won says what carried the
                // picture: IPv6, a home network, a VPN such as ZeroTier, or
                // the relay.
                let over = crate::dual::plain(connection.remote_address());
                log_line(&if per_frame {
                    format!("picture direct: carrying the picture over {over}, one stream per frame")
                } else {
                    format!("picture direct: carrying the picture over {over}")
                });
                // The first write makes the stream visible to the watcher. The
                // per-frame path sends one hello byte; the older path, the
                // held picture bytes.
                let first: &[u8] = if per_frame { &[crate::frames::HELLO] } else { &prelude };
                if !first.is_empty() && send.write_all(first).await.is_err() {
                    log_line("picture direct: direct send failed, using the screen track");
                    drop(send);
                    drop(recv);
                    drop(connection);
                    let _ = announce.send(false);
                    release_to_media(&participant, tcp, &room_media).await;
                } else {
                    room_media.store(false, Ordering::Release);
                    publish_mode(&participant, MEDIA_DIRECT).await;
                    if per_frame {
                        crate::frames::send(tcp, prelude, connection, send, recv).await;
                    } else {
                        let sharing = Sharing {
                            connection,
                            meter: &crate::link::SHARE_LINK,
                        };
                        bridge(tcp, send, recv, Some(sharing)).await;
                    }
                    log_line("picture direct: picture stopped");
                }
            }
            Choice::Room { tcp, prelude } => {
                let _ = announce.send(false);
                drop(prelude);
                let sending = release_to_media(&participant, tcp, &room_media);
                tokio::pin!(sending);
                loop {
                    tokio::select! {
                        _ = &mut sending => break,
                        incoming = endpoint.accept() => {
                            // The watcher may still be punching. Refuse it so
                            // that attempt does not take the local player.
                            drop(incoming);
                        }
                        changed = alive.changed() => {
                            if changed.is_err() || !*alive.borrow() {
                                return;
                            }
                        }
                    }
                }
            }
            Choice::Stop => return,
        }
    }
}

async fn choose(
    endpoint: &quinn::Endpoint,
    mut tcp: tokio::net::TcpStream,
    alive: &mut tokio::sync::watch::Receiver<bool>,
    wait: Duration,
) -> Choice {
    tcp.set_nodelay(true).ok();
    let (ready_tx, mut ready_rx) = tokio::sync::mpsc::channel(1);
    let mut hold = Hold::default();
    let mut buf = vec![0u8; 64 * 1024];
    let deadline = tokio::time::sleep(wait);
    tokio::pin!(deadline);
    loop {
        tokio::select! {
            changed = alive.changed() => {
                if changed.is_err() || !*alive.borrow() {
                    return Choice::Stop;
                }
            }
            _ = &mut deadline => break,
            incoming = endpoint.accept() => {
                let Some(incoming) = incoming else {
                    return Choice::Stop;
                };
                let tx = ready_tx.clone();
                let from = crate::dual::plain(incoming.remote_address());
                log_line(&format!("picture direct: watcher knocked from {from}"));
                tokio::spawn(async move {
                    match tokio::time::timeout(Duration::from_secs(3), incoming).await {
                        Ok(Ok(connection)) => {
                            let _ = tx.try_send(connection);
                        }
                        Ok(Err(err)) => log_line(&format!("picture direct: handshake from {from} failed ({err})")),
                        Err(_) => log_line(&format!("picture direct: handshake from {from} timed out")),
                    }
                });
            }
            ready = ready_rx.recv() => {
                let Some(connection) = ready else {
                    continue;
                };
                let from = crate::dual::plain(connection.remote_address());
                match open_picture(connection).await {
                    Some(opened) => {
                        return Choice::Direct {
                            connection: opened.0,
                            send: opened.1,
                            recv: opened.2,
                            tcp,
                            prelude: hold.take_for_send(),
                        };
                    }
                    None => log_line(&format!("picture direct: {from} connected but the picture stream did not open")),
                }
            }
            read = tcp.read(&mut buf) => match read {
                Ok(0) | Err(_) => return Choice::Stop,
                Ok(size) => hold.push(&buf[..size]),
            },
        }
    }
    if let Ok(connection) = ready_rx.try_recv() {
        if let Some(opened) = open_picture(connection).await {
            return Choice::Direct {
                connection: opened.0,
                send: opened.1,
                recv: opened.2,
                tcp,
                prelude: hold.take_for_send(),
            };
        }
    }
    Choice::Room {
        tcp,
        prelude: hold.take_for_send(),
    }
}

async fn open_picture(
    connection: quinn::Connection,
) -> Option<(quinn::Connection, quinn::SendStream, quinn::RecvStream)> {
    match tokio::time::timeout(Duration::from_secs(2), connection.open_bi()).await {
        Ok(Ok((send, recv))) => Some((connection, send, recv)),
        _ => None,
    }
}

/// The punch did not open. Drop the local picture bytes so the encoder does
/// not block, and tell the watcher to use the screen track.
async fn release_to_media(
    participant: &LocalParticipant,
    mut tcp: tokio::net::TcpStream,
    room_media: &AtomicBool,
) {
    room_media.store(true, Ordering::Release);
    log_line("picture room: no direct path, sending the screen track");
    publish_mode(participant, MEDIA_ROOM).await;
    let mut buf = vec![0u8; 64 * 1024];
    loop {
        match tcp.read(&mut buf).await {
            Ok(0) | Err(_) => break,
            Ok(_) => {}
        }
    }
}

async fn publish_mode(participant: &LocalParticipant, mode: &[u8]) {
    let sent = participant
        .publish_data(DataPacket {
            payload: mode.to_vec(),
            topic: Some(MEDIA_TOPIC.to_string()),
            reliable: true,
            destination_identities: Vec::new(),
        })
        .await;
    if sent.is_err() {
        log_line("picture room: the watcher was not told which path to use");
    }
}

/// Play picture bytes that arrived through the room. Direct playback is a
/// different connection, used only when that path opens a stream.
pub async fn play_room(
    mut incoming: UnboundedReceiver<(String, Vec<u8>)>,
    playback: SocketAddr,
    stop: Arc<AtomicBool>,
) {
    let mut writer: Option<tokio::net::tcp::OwnedWriteHalf> = None;
    let mut active: Option<String> = None;
    let mut idle = tokio::time::Instant::now();
    loop {
        if stop.load(Ordering::Acquire) {
            break;
        }
        let packet = tokio::select! {
            packet = incoming.recv() => packet,
            _ = tokio::time::sleep(Duration::from_millis(200)) => {
                if writer.is_some() && idle.elapsed() > Duration::from_secs(3) {
                    log_line("picture room: sender stopped");
                    writer = None;
                    active = None;
                }
                continue;
            }
        };
        let Some((from, packet)) = packet else {
            break;
        };
        if packet.is_empty() {
            continue;
        }
        if active.as_ref().is_some_and(|current| current != &from) && packet[0] != ROOM_START {
            continue;
        }
        idle = tokio::time::Instant::now();
        match packet[0] {
            ROOM_START => {
                active = Some(from);
                writer = None;
                match tokio::net::TcpStream::connect(playback).await {
                    Ok(stream) => {
                        stream.set_nodelay(true).ok();
                        log_line("picture room: connected");
                        let (_read, mut write) = stream.into_split();
                        if packet.len() > 1 && write.write_all(&packet[1..]).await.is_err() {
                            log_line("picture room: playback write stopped");
                            continue;
                        }
                        writer = Some(write);
                    }
                    Err(err) => log_line(&format!("picture room: playback did not open ({err})")),
                }
            }
            ROOM_MORE => {
                if let Some(write) = writer.as_mut() {
                    if write.write_all(&packet[1..]).await.is_err() {
                        log_line("picture room: playback write stopped");
                        writer = None;
                    }
                }
            }
            ROOM_END => {
                writer = None;
                log_line("picture room: share ended");
            }
            _ => {}
        }
    }
}

/// Bytes already read from the sender, kept aligned to picture frames.
/// A keyframe is the first byte a watcher can decode, so anything older than
/// the latest keyframe is dropped once the buffer grows.
#[derive(Default)]
struct Hold {
    buf: Vec<u8>,
}

impl Hold {
    fn push(&mut self, bytes: &[u8]) {
        self.buf.extend_from_slice(bytes);
        self.shrink();
    }

    fn shrink(&mut self) {
        let mut pos = 0usize;
        let mut key_at = None;
        let mut complete = 0usize;
        while pos + FRAME_HEADER <= self.buf.len() {
            let magic = u32::from_le_bytes(self.buf[pos..pos + 4].try_into().unwrap());
            if magic != FRAME_MAGIC {
                pos += 1;
                continue;
            }
            let flags = self.buf[pos + 5];
            let len = u32::from_le_bytes(self.buf[pos + 12..pos + 16].try_into().unwrap()) as usize;
            if len > 8 * 1024 * 1024 {
                pos += 1;
                continue;
            }
            if pos + FRAME_HEADER + len > self.buf.len() {
                break;
            }
            if flags & FRAME_FLAG_KEY != 0 && flags & FRAME_FLAG_AUDIO == 0 {
                key_at = Some(pos);
            }
            pos += FRAME_HEADER + len;
            complete = pos;
        }
        if self.buf.len() > HOLD_CAP {
            if let Some(key) = key_at {
                if key > 0 {
                    self.buf.drain(..key);
                }
            } else if complete > 0 && complete < self.buf.len() {
                self.buf.drain(..complete);
            } else if complete > 0 {
                self.buf.clear();
            }
        }
        self.drop_before_key();
    }

    fn drop_before_key(&mut self) {
        let Some(key) = self.first_key() else {
            return;
        };
        if key > 0 {
            self.buf.drain(..key);
        }
    }

    fn first_key(&self) -> Option<usize> {
        let mut pos = 0usize;
        while pos + FRAME_HEADER <= self.buf.len() {
            let magic = u32::from_le_bytes(self.buf[pos..pos + 4].try_into().unwrap());
            if magic != FRAME_MAGIC {
                return None;
            }
            let flags = self.buf[pos + 5];
            let len = u32::from_le_bytes(self.buf[pos + 12..pos + 16].try_into().unwrap()) as usize;
            if len > 8 * 1024 * 1024 {
                return None;
            }
            if flags & FRAME_FLAG_KEY != 0 && flags & FRAME_FLAG_AUDIO == 0 {
                return Some(pos);
            }
            if pos + FRAME_HEADER + len > self.buf.len() {
                return None;
            }
            pos += FRAME_HEADER + len;
        }
        None
    }

    fn take_for_send(&mut self) -> Vec<u8> {
        let mut pos = 0usize;
        let mut latest = None;
        while pos + FRAME_HEADER <= self.buf.len() {
            let magic = u32::from_le_bytes(self.buf[pos..pos + 4].try_into().unwrap());
            if magic != FRAME_MAGIC {
                break;
            }
            let flags = self.buf[pos + 5];
            let len = u32::from_le_bytes(self.buf[pos + 12..pos + 16].try_into().unwrap()) as usize;
            if len > 8 * 1024 * 1024 || pos + FRAME_HEADER + len > self.buf.len() {
                break;
            }
            if flags & FRAME_FLAG_KEY != 0 && flags & FRAME_FLAG_AUDIO == 0 {
                latest = Some(pos);
            }
            pos += FRAME_HEADER + len;
        }
        if let Some(key) = latest {
            if key > 0 {
                self.buf.drain(..key);
            }
        }
        std::mem::take(&mut self.buf)
    }
}

fn log_line(line: &str) {
    println!("{line}");
    crate::audio::session_log(line);
}

/// The sharer's side of the bridge watches the link it is filling.
struct Sharing {
    connection: quinn::Connection,
    meter: &'static crate::link::LinkMeter,
}

impl Sharing {
    fn wire(&self) -> crate::link::Wire {
        let stats = self.connection.stats();
        crate::link::Wire {
            udp_bytes: stats.udp_tx.bytes,
            sent_packets: stats.path.sent_packets,
            lost_packets: stats.path.lost_packets,
        }
    }
}

async fn bridge(
    local: tokio::net::TcpStream,
    mut send: quinn::SendStream,
    mut recv: quinn::RecvStream,
    sharing: Option<Sharing>,
) {
    local.set_nodelay(true).ok();
    if sharing.is_some() {
        // The kernel grows a loopback buffer to megabytes when the reader
        // falls behind, and every byte there is a picture the watcher sees
        // late. The encoder's side of the pipe is capped the same way.
        let _ = socket2::SockRef::from(&local).set_recv_buffer_size(256 * 1024);
    }
    let (mut reader, mut writer) = local.into_split();
    // The two directions have to stay independent. The watcher often sends
    // nothing, and treating that quiet direction as a closed connection was
    // throwing away the picture.
    let to_remote = async move {
        let mut buf = vec![0u8; 64 * 1024];
        let mut sent = 0u64;
        let mut sampler = crate::link::Sampler::default();
        let mut window = std::time::Instant::now();
        if let Some(sharing) = &sharing {
            sampler.close(Duration::ZERO, sharing.wire());
        }
        loop {
            let size = match reader.read(&mut buf).await {
                Ok(0) | Err(_) => break,
                Ok(size) => size,
            };
            let started = std::time::Instant::now();
            if send.write_all(&buf[..size]).await.is_err() {
                log_line(&format!("picture direct: send stopped after {sent} bytes"));
                break;
            }
            if let Some(sharing) = &sharing {
                sampler.waited(started.elapsed());
                let elapsed = window.elapsed();
                if elapsed >= crate::link::SAMPLE {
                    window = std::time::Instant::now();
                    let stats = sharing.connection.stats();
                    sharing
                        .connection
                        .set_send_window(crate::link::send_window_for(stats.path.cwnd));
                    if let Some(bps) = sampler.close(elapsed, sharing.wire()) {
                        sharing.meter.report(bps);
                    }
                }
            }
            if sent == 0 {
                println!("picture direct: sending picture bytes");
            }
            sent += size as u64;
        }
        let _ = send.finish();
    };
    let to_local = async move {
        let mut buf = vec![0u8; 64 * 1024];
        let mut received = 0u64;
        loop {
            match recv.read(&mut buf).await {
                Ok(Some(size)) if size > 0 => {
                    if writer.write_all(&buf[..size]).await.is_err() {
                        log_line(&format!("picture direct: playback write stopped after {received} bytes"));
                        break;
                    }
                    if received == 0 {
                        println!("picture direct: picture bytes arrived");
                    }
                    received += size as u64;
                }
                Ok(_) => break,
                Err(err) => {
                    log_line(&format!("picture direct: receive stopped after {received} bytes ({err})"));
                    break;
                }
            }
        }
    };
    tokio::join!(to_remote, to_local);
}

/// The system default UDP buffers are small (about 64 KB on Windows). A
/// keyframe at 20 Mbps arrives as a burst of hundreds of packets, and what
/// does not fit is dropped by the OS before QUIC sees it, which QUIC then reads
/// as congestion. The OS caps these values; a refusal leaves the default.
fn widen_buffers(socket: &UdpSocket) {
    let reference = socket2::SockRef::from(socket);
    let _ = reference.set_recv_buffer_size(4 * 1024 * 1024);
    let _ = reference.set_send_buffer_size(1024 * 1024);
}

fn prepare() -> Result<(UdpSocket, Vec<SocketAddr>)> {
    // One socket for both families: IPv6 has no NAT, so two machines with
    // public IPv6 (most Indian mobile and fibre lines) can usually connect
    // directly where IPv4 needs a relay.
    let socket = crate::dual::bind().context("udp bind")?;
    widen_buffers(&socket);
    socket
        .set_read_timeout(Some(Duration::from_secs(2)))
        .ok();
    let port = socket.local_addr().context("local port")?.port();
    let mut candidates = local_candidates(port, crate::dual::is_dual(&socket));
    match stun_mapped(&socket) {
        Ok(mapped) if mapped.is_ipv4() && !candidates.contains(&mapped) => candidates.push(mapped),
        Ok(_) => {}
        Err(err) => log_line(&format!("picture direct: public address unavailable ({err:#})")),
    }
    candidates.sort_by_key(rank);
    candidates.dedup();
    if candidates.is_empty() {
        bail!("this app has no address to share");
    }
    Ok((socket, candidates))
}

/// `v6`: the socket is dual-stack, so its public IPv6 addresses count too.
fn local_candidates(port: u16, v6: bool) -> Vec<SocketAddr> {
    if_addrs::get_if_addrs()
        .unwrap_or_default()
        .into_iter()
        .filter_map(|iface| {
            if virtual_adapter(&iface.name) {
                return None;
            }
            match iface.addr {
                if_addrs::IfAddr::V4(addr)
                    if !addr.ip.is_loopback() && !addr.ip.is_link_local() =>
                {
                    Some(SocketAddr::new(IpAddr::V4(addr.ip), port))
                }
                if_addrs::IfAddr::V6(addr) if v6 && crate::dual::is_global_v6(&addr.ip) => {
                    Some(SocketAddr::new(IpAddr::V6(addr.ip), port))
                }
                _ => None,
            }
        })
        .collect()
}

fn virtual_adapter(name: &str) -> bool {
    let name = name.to_ascii_lowercase();
    [
        "virtualbox",
        "vmware",
        "hyper-v",
        "vethernet",
        "docker",
        "bluetooth",
        "teredo",
        "wsl",
        "awdl",
        "llw",
        "bridge",
        "gif",
        "stf",
        "pktap",
        "ipsec",
        "anpi",
    ]
    .iter()
    .any(|label| name.contains(label))
}

fn rank(addr: &SocketAddr) -> u8 {
    let ip = match addr.ip() {
        IpAddr::V4(ip) => ip,
        // A public IPv6 address is a direct path with no NAT in the way.
        IpAddr::V6(ip) if crate::dual::is_global_v6(&ip) => return 1,
        IpAddr::V6(_) => return 4,
    };
    let [first, second, third, _] = ip.octets();
    // VirtualBox's host-only network, and the iPhone USB/hotspot range. Both
    // are private addresses on this computer and are not the other machine's path.
    if (first == 192 && second == 168 && third == 56) || (first == 172 && second == 20 && third == 10) {
        return 5;
    }
    if ip.is_private() {
        return 0;
    }
    if first == 100 && (second & 0xc0) == 64 {
        return 1;
    }
    2
}

fn join_addrs(addrs: &[SocketAddr]) -> String {
    addrs
        .iter()
        .map(|addr| addr.to_string())
        .collect::<Vec<_>>()
        .join(", ")
}

fn stun_mapped(socket: &UdpSocket) -> Result<SocketAddr> {
    let mut last = anyhow::anyhow!("no STUN server answered");
    for server in ["stun.l.google.com:19302", "stun.cloudflare.com:3478"] {
        match stun_query(socket, server) {
            Ok(mapped) if mapped.is_ipv4() => return Ok(mapped),
            Ok(_) => {}
            Err(err) => last = err,
        }
    }
    Err(last)
}

fn stun_query(socket: &UdpSocket, server: &str) -> Result<SocketAddr> {
    use std::net::ToSocketAddrs;
    let addresses: Vec<SocketAddr> = server
        .to_socket_addrs()
        .with_context(|| format!("resolve {server}"))?
        .filter(|addr| addr.is_ipv4())
        .collect();
    if addresses.is_empty() {
        bail!("{server} has no IPv4 address");
    }
    let mut last = anyhow::anyhow!("{server} did not answer on IPv4");
    for address in addresses {
        match stun_exchange(socket, address) {
            Ok(mapped) if mapped.is_ipv4() => return Ok(mapped),
            Ok(mapped) => last = anyhow::anyhow!("stun {address} returned {mapped}"),
            Err(err) => last = err,
        }
    }
    Err(last)
}

fn stun_exchange(socket: &UdpSocket, server: SocketAddr) -> Result<SocketAddr> {
    let txid = transaction_id();
    crate::dual::send_to(socket, &binding_request(&txid), server)
        .with_context(|| format!("stun {server}"))?;
    let mut buf = [0u8; 1500];
    let (size, _) = socket
        .recv_from(&mut buf)
        .with_context(|| format!("stun {server} timed out"))?;
    let mapped = parse_xor_mapped(&buf[..size])?;
    if buf[8..20] != txid {
        bail!("stun response was for a different request");
    }
    Ok(mapped)
}

fn binding_request(txid: &[u8; 12]) -> [u8; 20] {
    let mut packet = [0u8; 20];
    packet[1] = 0x01;
    packet[4..8].copy_from_slice(&COOKIE.to_be_bytes());
    packet[8..20].copy_from_slice(txid);
    packet
}

fn transaction_id() -> [u8; 12] {
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|time| time.as_nanos())
        .unwrap_or(1);
    let mut id = [0u8; 12];
    id[..8].copy_from_slice(&nanos.to_le_bytes()[..8]);
    id[8] = 0xdc;
    id
}

pub(crate) fn parse_xor_mapped(packet: &[u8]) -> Result<SocketAddr> {
    if packet.len() < 20 {
        bail!("short stun response");
    }
    let message_type = u16::from_be_bytes([packet[0], packet[1]]);
    if message_type != 0x0101 {
        bail!("not a binding response");
    }
    let cookie = u32::from_be_bytes([packet[4], packet[5], packet[6], packet[7]]);
    if cookie != COOKIE {
        bail!("bad stun cookie");
    }
    let txid = &packet[8..20];
    let message_len = u16::from_be_bytes([packet[2], packet[3]]) as usize;
    let end = 20 + message_len;
    if packet.len() < end {
        bail!("truncated stun response");
    }
    let mut offset = 20;
    while offset + 4 <= end {
        let attribute = u16::from_be_bytes([packet[offset], packet[offset + 1]]);
        let len = u16::from_be_bytes([packet[offset + 2], packet[offset + 3]]) as usize;
        let value = offset + 4;
        if value + len > end {
            bail!("bad stun attribute");
        }
        if attribute == 0x0020 {
            return decode_xor(&packet[value..value + len], cookie, txid);
        }
        let padded = len + (4 - len % 4) % 4;
        offset = value + padded;
    }
    bail!("stun response had no mapped address")
}

fn decode_xor(value: &[u8], cookie: u32, txid: &[u8]) -> Result<SocketAddr> {
    if value.len() < 4 {
        bail!("short mapped address");
    }
    let family = value[1];
    let xport = u16::from_be_bytes([value[2], value[3]]);
    let port = xport ^ ((cookie >> 16) as u16);
    if family == 0x01 {
        if value.len() < 8 {
            bail!("short ipv4 address");
        }
        let raw = u32::from_be_bytes([value[4], value[5], value[6], value[7]]);
        return Ok(SocketAddr::new(IpAddr::V4(Ipv4Addr::from(raw ^ cookie)), port));
    }
    if family == 0x02 {
        if value.len() < 20 || txid.len() < 12 {
            bail!("short ipv6 address");
        }
        let mut mask = [0u8; 16];
        mask[..4].copy_from_slice(&cookie.to_be_bytes());
        mask[4..16].copy_from_slice(&txid[..12]);
        let mut addr = [0u8; 16];
        for (index, byte) in addr.iter_mut().enumerate() {
            *byte = value[4 + index] ^ mask[index];
        }
        return Ok(SocketAddr::new(IpAddr::V6(Ipv6Addr::from(addr)), port));
    }
    bail!("unknown address family")
}

fn make_cert() -> Result<Identity> {
    let certified = rcgen::generate_simple_self_signed(vec!["dcmax".to_string()])
        .context("picture certificate")?;
    Ok(Identity {
        cert: certified.cert.der().to_vec(),
        key: certified.key_pair.serialize_der(),
    })
}

fn provider() -> Arc<rustls::crypto::CryptoProvider> {
    Arc::new(rustls::crypto::ring::default_provider())
}

fn transport() -> Arc<quinn::TransportConfig> {
    let mut transport = quinn::TransportConfig::default();
    transport.keep_alive_interval(Some(Duration::from_secs(5)));
    // Tailscale's tunnel is 1280 bytes. Letting QUIC grow past that drops the
    // picture while the handshake, which stays small, still succeeds.
    transport.initial_mtu(1200);
    transport.mtu_discovery_config(None);
    // One megabyte is about a tenth of a second at 80 Mbps. The old 8 MB
    // window held the pictures the viewer had not reached yet, so the share
    // played that backlog instead of the live screen.
    let window = quinn::VarInt::from_u32(1024 * 1024);
    transport.receive_window(window);
    transport.stream_receive_window(window);
    transport.send_window(1024 * 1024);
    // The per-frame path opens a stream for every frame and audio packet:
    // about 110 a second, each open until the watcher has read it.
    transport.max_concurrent_uni_streams(quinn::VarInt::from_u32(512));
    // Streams of equal priority leave in the order they were written, so
    // frames are not interleaved and a healthy link delivers them in order.
    transport.send_fairness(false);
    // BBR paces to the rate it measures and does not read a lost packet as
    // a full link. Cubic halves on every loss, so a lossy hotspot carried a
    // fraction of what it could and the picture fell seconds behind
    // (`paced_survey`, 6 Mbps link, 1% loss: about 80 ms against 2.5 s).
    // `YATAI_CC=cubic` brings the old controller back for a comparison.
    if std::env::var("YATAI_CC").as_deref() != Ok("cubic") {
        transport.congestion_controller_factory(Arc::new(quinn::congestion::BbrConfig::default()));
    }
    Arc::new(transport)
}

fn server_endpoint(socket: UdpSocket, identity: &Identity) -> Result<quinn::Endpoint> {
    let provider = provider();
    let cert = CertificateDer::from(identity.cert.clone());
    let key = PrivateKeyDer::Pkcs8(PrivatePkcs8KeyDer::from(identity.key.clone()));
    let mut crypto = rustls::ServerConfig::builder_with_provider(provider)
        .with_safe_default_protocol_versions()
        .context("tls versions")?
        .with_no_client_auth()
        .with_single_cert(vec![cert], key)
        .context("tls certificate")?;
    crypto.alpn_protocols = crate::frames::production_alpn();
    let mut server = quinn::ServerConfig::with_crypto(Arc::new(
        quinn::crypto::rustls::QuicServerConfig::try_from(crypto)
            .map_err(|err| anyhow::anyhow!("quic server: {err}"))?,
    ));
    server.transport_config(transport());
    quinn::Endpoint::new(
        quinn::EndpointConfig::default(),
        Some(server),
        socket,
        quinn::default_runtime().context("quic runtime")?,
    )
    .context("quic endpoint")
}

fn client_endpoint(socket: UdpSocket, expected: Vec<u8>) -> Result<quinn::Endpoint> {
    client_endpoint_with(socket, expected, crate::frames::production_alpn())
}

fn client_endpoint_with(socket: UdpSocket, expected: Vec<u8>, alpn: Vec<Vec<u8>>) -> Result<quinn::Endpoint> {
    let provider = provider();
    let verifier = Arc::new(PinCert {
        expected,
        provider: Arc::clone(&provider),
    });
    let mut crypto = rustls::ClientConfig::builder_with_provider(provider)
        .with_safe_default_protocol_versions()
        .context("tls versions")?
        .dangerous()
        .with_custom_certificate_verifier(verifier)
        .with_no_client_auth();
    crypto.alpn_protocols = alpn;
    let mut client = quinn::ClientConfig::new(Arc::new(
        quinn::crypto::rustls::QuicClientConfig::try_from(crypto)
            .map_err(|err| anyhow::anyhow!("quic client: {err}"))?,
    ));
    client.transport_config(transport());
    let mut endpoint = quinn::Endpoint::new(
        quinn::EndpointConfig::default(),
        None,
        socket,
        quinn::default_runtime().context("quic runtime")?,
    )
    .context("quic endpoint")?;
    endpoint.set_default_client_config(client);
    Ok(endpoint)
}

#[derive(Debug)]
struct PinCert {
    expected: Vec<u8>,
    provider: Arc<rustls::crypto::CryptoProvider>,
}

impl rustls::client::danger::ServerCertVerifier for PinCert {
    fn verify_server_cert(
        &self,
        end_entity: &CertificateDer<'_>,
        _intermediates: &[CertificateDer<'_>],
        _server_name: &rustls::pki_types::ServerName<'_>,
        _ocsp_response: &[u8],
        _now: rustls::pki_types::UnixTime,
    ) -> Result<rustls::client::danger::ServerCertVerified, rustls::Error> {
        if end_entity.as_ref() != self.expected.as_slice() {
            return Err(rustls::Error::General(
                "picture certificate does not match the one announced in the room".into(),
            ));
        }
        Ok(rustls::client::danger::ServerCertVerified::assertion())
    }

    fn verify_tls12_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &rustls::DigitallySignedStruct,
    ) -> Result<rustls::client::danger::HandshakeSignatureValid, rustls::Error> {
        rustls::crypto::verify_tls12_signature(
            message,
            cert,
            dss,
            &self.provider.signature_verification_algorithms,
        )
    }

    fn verify_tls13_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &rustls::DigitallySignedStruct,
    ) -> Result<rustls::client::danger::HandshakeSignatureValid, rustls::Error> {
        rustls::crypto::verify_tls13_signature(
            message,
            cert,
            dss,
            &self.provider.signature_verification_algorithms,
        )
    }

    fn supported_verify_schemes(&self) -> Vec<rustls::SignatureScheme> {
        self.provider
            .signature_verification_algorithms
            .supported_schemes()
    }
}

fn hex(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        out.push(HEX[(byte >> 4) as usize] as char);
        out.push(HEX[(byte & 0x0f) as usize] as char);
    }
    out
}

fn unhex(text: &str) -> Result<Vec<u8>> {
    if text.len() % 2 != 0 {
        bail!("bad certificate");
    }
    let bytes = text.as_bytes();
    let mut out = Vec::with_capacity(text.len() / 2);
    let mut index = 0;
    while index < bytes.len() {
        let high = hex_value(bytes[index])?;
        let low = hex_value(bytes[index + 1])?;
        out.push((high << 4) | low);
        index += 2;
    }
    Ok(out)
}

fn hex_value(byte: u8) -> Result<u8> {
    match byte {
        b'0'..=b'9' => Ok(byte - b'0'),
        b'a'..=b'f' => Ok(byte - b'a' + 10),
        b'A'..=b'F' => Ok(byte - b'A' + 10),
        _ => bail!("bad certificate"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stun_xor_mapped_address_decodes() {
        let mut packet = vec![
            0x01, 0x01, 0x00, 0x0c, 0x21, 0x12, 0xa4, 0x42, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
            0x00, 0x20, 0x00, 0x08, 0x00, 0x01, 0xe2, 0x42, 0xea, 0x12, 0xd5, 0x48,
        ];
        packet[8] = 0x11;
        let mapped = parse_xor_mapped(&packet).unwrap();
        assert_eq!(mapped, "203.0.113.10:50000".parse().unwrap());
    }

    #[tokio::test]
    async fn quic_stream_delivers_a_frame() {
        let identity = make_cert().unwrap();
        let server_socket = UdpSocket::bind("127.0.0.1:0").unwrap();
        let client_socket = UdpSocket::bind("127.0.0.1:0").unwrap();
        let server_addr = server_socket.local_addr().unwrap();
        let expected = identity.cert.clone();
        let server = tokio::spawn(async move {
            let endpoint = server_endpoint(server_socket, &identity).unwrap();
            let incoming = endpoint.accept().await.unwrap();
            let connection = incoming.await.unwrap();
            let (mut send, mut recv) = connection.open_bi().await.unwrap();
            send.write_all(b"frame").await.unwrap();
            let mut buf = [0u8; 5];
            recv.read_exact(&mut buf).await.unwrap();
            assert_eq!(&buf, b"audio");
            tokio::time::sleep(Duration::from_millis(200)).await;
        });
        let mut endpoint = client_endpoint(client_socket, expected).unwrap();
        let connection = connect_with_retry(&endpoint, server_addr, Duration::from_secs(3))
            .await
            .unwrap();
        let (mut send, mut recv) = connection.accept_bi().await.unwrap();
        let mut buf = [0u8; 5];
        recv.read_exact(&mut buf).await.unwrap();
        assert_eq!(&buf, b"frame");
        send.write_all(b"audio").await.unwrap();
        server.await.unwrap();
    }

    fn picture_frame(key: bool, payload: &[u8]) -> Vec<u8> {
        let mut bytes = Vec::new();
        bytes.extend_from_slice(&FRAME_MAGIC.to_le_bytes());
        bytes.push(2);
        bytes.push(if key { FRAME_FLAG_KEY } else { 0 });
        bytes.push(0);
        bytes.push(0);
        bytes.extend_from_slice(&0u16.to_le_bytes());
        bytes.extend_from_slice(&0u16.to_le_bytes());
        bytes.extend_from_slice(&(payload.len() as u32).to_le_bytes());
        bytes.extend_from_slice(&0u32.to_le_bytes());
        bytes.extend_from_slice(&1i64.to_le_bytes());
        bytes.extend_from_slice(payload);
        bytes
    }

    #[test]
    fn held_picture_starts_at_a_keyframe() {
        let mut hold = Hold::default();
        hold.push(&picture_frame(false, b"old"));
        let key = picture_frame(true, b"key");
        assert_eq!(key.len(), FRAME_HEADER + 3);
        hold.push(&key[..10]);
        hold.push(&key[10..]);
        hold.push(&picture_frame(false, b"next"));
        let newer = picture_frame(true, b"new");
        hold.push(&newer);
        let bytes = hold.take_for_send();
        assert!(bytes.starts_with(&newer));
        assert!(!bytes.windows(3).any(|win| win == b"old"));
        assert!(!bytes.windows(4).any(|win| win == b"next"));
    }

    // ---- The picture through the UDP relay ----

    /// The same pairing as `workers/token/relay.js`, without tickets: one
    /// sharer and one watcher, packets copied between them.
    fn stand_in_relay() -> SocketAddr {
        let socket = UdpSocket::bind("127.0.0.1:0").unwrap();
        let addr = socket.local_addr().unwrap();
        std::thread::spawn(move || {
            let mut sharer: Option<SocketAddr> = None;
            let mut watcher: Option<SocketAddr> = None;
            let mut buf = vec![0u8; 2048];
            loop {
                let Ok((size, from)) = socket.recv_from(&mut buf) else { return };
                let packet = &buf[..size];
                if size >= 6 && &packet[..4] == b"YRLY" && packet[4] == 1 {
                    if packet[5] == b'h' { sharer = Some(from) } else { watcher = Some(from) }
                    let _ = socket.send_to(b"YRLY\x02", from);
                    continue;
                }
                let to = if Some(from) == sharer { watcher } else if Some(from) == watcher { sharer } else { None };
                if let Some(to) = to {
                    let _ = socket.send_to(packet, to);
                }
            }
        });
        addr
    }

    /// Both apps register with the relay; the sharer's own address does not
    /// answer, so the picture can only arrive through the relay.
    async fn share_through(relay: SocketAddr, sharer_ticket: &str, watcher_ticket: &str) {
        use crate::relayed::{register, RelayPass, SHARER, WATCHER};
        let identity = make_cert().unwrap();
        let expected = identity.cert.clone();
        let sharer_socket = crate::dual::bind().unwrap();
        let sharer_pass = RelayPass { addr: relay, ticket: sharer_ticket.to_string() };
        assert!(register(&sharer_socket, &sharer_pass, SHARER), "the sharer registers");
        let host = tokio::spawn(async move {
            let endpoint = server_endpoint(sharer_socket, &identity).unwrap();
            let connection = endpoint.accept().await.unwrap().await.unwrap();
            let (mut send, _recv) = connection.open_bi().await.unwrap();
            send.write_all(b"picture").await.unwrap();
            tokio::time::sleep(Duration::from_secs(1)).await;
        });

        let watcher_socket = crate::dual::bind().unwrap();
        let watcher_pass = RelayPass { addr: relay, ticket: watcher_ticket.to_string() };
        assert!(register(&watcher_socket, &watcher_pass, WATCHER), "the watcher registers");
        let endpoint = client_endpoint(watcher_socket, expected).unwrap();
        // Nothing listens here, the way a sharer behind a strict NAT looks.
        let dead_end = UdpSocket::bind("127.0.0.1:0").unwrap().local_addr().unwrap();
        let started = std::time::Instant::now();
        let (connection, _send, mut recv) = open_any(&endpoint, vec![dead_end], Some(relay)).await.unwrap();
        assert_eq!(crate::dual::plain(connection.remote_address()), relay);
        let mut buf = [0u8; 7];
        recv.read_exact(&mut buf).await.unwrap();
        assert_eq!(&buf, b"picture");
        assert!(started.elapsed() < RELAY_WAIT, "{:?}", started.elapsed());
        host.await.unwrap();
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn the_picture_goes_through_the_relay_when_the_sharer_cannot_be_reached() {
        share_through(stand_in_relay(), "sharer", "watcher").await;
    }

    /// The app's socket is dual-stack. QUIC on it must reach a sharer by its
    /// IPv4 address and by its IPv6 address, the way cards list them.
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn quic_on_the_dual_socket_reaches_ipv4_and_ipv6() {
        let sharer_socket = crate::dual::bind().unwrap();
        if !crate::dual::is_dual(&sharer_socket) {
            return;
        }
        let port = sharer_socket.local_addr().unwrap().port();
        let identity = make_cert().unwrap();
        let expected = identity.cert.clone();
        let sharer = tokio::spawn(async move {
            let endpoint = server_endpoint(sharer_socket, &identity).unwrap();
            let mut seen = Vec::new();
            for _ in 0..2 {
                let connection = endpoint.accept().await.unwrap().await.unwrap();
                seen.push(crate::dual::plain(connection.remote_address()));
                let (mut send, _recv) = connection.open_bi().await.unwrap();
                send.write_all(b"picture").await.unwrap();
                send.finish().unwrap();
                tokio::time::sleep(Duration::from_millis(200)).await;
            }
            seen
        });
        for target in [format!("127.0.0.1:{port}"), format!("[::1]:{port}")] {
            let socket = crate::dual::bind().unwrap();
            let endpoint = client_endpoint(socket, expected.clone()).unwrap();
            let peer: SocketAddr = target.parse().unwrap();
            let (_connection, _send, mut recv) = open_any(&endpoint, vec![peer], None).await.unwrap();
            let got = recv.read_to_end(16).await.unwrap();
            assert_eq!(got, b"picture", "via {target}");
        }
        let seen = sharer.await.unwrap();
        assert!(seen[0].is_ipv4(), "{seen:?}");
        assert!(seen[1].is_ipv6(), "{seen:?}");
    }

    /// Dead addresses listed first (another network's LAN, ZeroTier) must not
    /// hold back a working one. One after another, each cost two seconds.
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn a_dead_address_does_not_delay_a_working_one() {
        let identity = make_cert().unwrap();
        let expected = identity.cert.clone();
        let sharer_socket = UdpSocket::bind("127.0.0.1:0").unwrap();
        let sharer_addr = sharer_socket.local_addr().unwrap();
        let sharer = tokio::spawn(async move {
            let endpoint = server_endpoint(sharer_socket, &identity).unwrap();
            let connection = endpoint.accept().await.unwrap().await.unwrap();
            let (mut send, _recv) = connection.open_bi().await.unwrap();
            send.write_all(b"picture").await.unwrap();
            tokio::time::sleep(Duration::from_secs(2)).await;
        });
        // Bound and never read: packets to it vanish, like a far LAN address.
        let silent = UdpSocket::bind("127.0.0.1:0").unwrap();
        let peers = vec![silent.local_addr().unwrap(), sharer_addr];
        let endpoint = client_endpoint(UdpSocket::bind("127.0.0.1:0").unwrap(), expected).unwrap();
        let started = std::time::Instant::now();
        let (_connection, _send, mut recv) = open_any(&endpoint, peers, None).await.unwrap();
        let mut got = [0u8; 7];
        recv.read_exact(&mut got).await.unwrap();
        assert_eq!(&got, b"picture");
        assert!(started.elapsed() < Duration::from_secs(1), "{:?}", started.elapsed());
        sharer.abort();
        drop(silent);
    }

    /// Against the real relay. Start it, then pass its address and two
    /// tickets for one room:
    /// `RELAY_ADDR=127.0.0.1:3479 SHARER_TICKET=.. WATCHER_TICKET=.. cargo test --lib real_relay -- --ignored`
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    #[ignore]
    async fn real_relay() {
        let relay = std::env::var("RELAY_ADDR").unwrap().parse().unwrap();
        let sharer = std::env::var("SHARER_TICKET").unwrap();
        let watcher = std::env::var("WATCHER_TICKET").unwrap();
        share_through(relay, &sharer, &watcher).await;
    }

    /// Two machines, same settings as the app. On the sharer:
    /// `LAN_PORT=47999 cargo test --release --lib lan_host -- --ignored --nocapture`
    /// It prints the certificate; give it to the watcher as LAN_CERT with
    /// LAN_PEER=<sharer ip>:47999 and run `lan_watch`.
    #[tokio::test]
    #[ignore]
    async fn lan_host() {
        // LAN_PORT=app takes the app's own path: STUN lookup and candidates.
        let socket = if std::env::var("LAN_PORT").unwrap() == "app" {
            let (socket, candidates) = prepare().unwrap();
            println!("LAN_ADDRS={}", join_addrs(&candidates).replace(' ', ""));
            socket
        } else {
            let port: u16 = std::env::var("LAN_PORT").unwrap().parse().unwrap();
            let socket = UdpSocket::bind(("0.0.0.0", port)).unwrap();
            if std::env::var("LAN_NARROW").is_err() {
                widen_buffers(&socket);
            }
            socket
        };
        let identity = make_cert().unwrap();
        println!("LAN_CERT={}", hex(&identity.cert));
        let endpoint = server_endpoint(socket, &identity).unwrap();
        let until = tokio::time::Instant::now() + Duration::from_secs(120);
        while let Ok(Some(incoming)) = tokio::time::timeout_at(until, endpoint.accept()).await {
            println!("lan_host: packet from {}", incoming.remote_address());
            match incoming.await {
                Ok(connection) => {
                    println!("lan_host: connected {}", connection.remote_address());
                    let (mut send, _recv) = connection.open_bi().await.unwrap();
                    send.write_all(b"hello").await.unwrap();
                    send.finish().unwrap();
                    tokio::time::sleep(Duration::from_secs(1)).await;
                }
                Err(err) => println!("lan_host: handshake failed ({err})"),
            }
        }
    }

    #[tokio::test]
    #[ignore]
    async fn lan_watch() {
        let expected = unhex(&std::env::var("LAN_CERT").unwrap()).unwrap();
        // LAN_ADDRS: the sharer's card, dialed the way follow() dials it.
        if let Ok(addrs) = std::env::var("LAN_ADDRS") {
            let card = Card {
                id: "pc".into(),
                role: "host".into(),
                addr: String::new(),
                addrs: addrs.split(',').map(str::to_string).collect(),
                cert: String::new(),
                relay: false,
            };
            let targets = card.targets();
            let (socket, _) = prepare().unwrap();
            let started = std::time::Instant::now();
            let (socket, reached) = punch_owned(socket, targets.clone()).await.unwrap();
            println!("lan_watch: punch {:?} reached {:?}", started.elapsed(), reached);
            let endpoint = client_endpoint(socket, expected).unwrap();
            let order = dial_order(&reached, &targets);
            println!("lan_watch: dial order {order:?}");
            let (_connection, _send, mut recv) = open_any(&endpoint, order, None).await.unwrap();
            println!("lan_watch: picture stream in {:?}", started.elapsed());
            let got = recv.read_to_end(64).await.unwrap();
            println!("lan_watch: got {:?}", String::from_utf8_lossy(&got));
            return;
        }
        let peer: SocketAddr = std::env::var("LAN_PEER").unwrap().parse().unwrap();
        let socket = UdpSocket::bind("0.0.0.0:0").unwrap();
        if std::env::var("LAN_NARROW").is_err() {
            widen_buffers(&socket);
        }
        let endpoint = client_endpoint(socket, expected).unwrap();
        let started = std::time::Instant::now();
        let connection = connect_with_retry(&endpoint, peer, Duration::from_secs(4)).await.unwrap();
        println!("lan_watch: connected in {:?}", started.elapsed());
        let (_send, mut recv) = connection.accept_bi().await.unwrap();
        let got = recv.read_to_end(64).await.unwrap();
        println!("lan_watch: got {:?}", String::from_utf8_lossy(&got));
    }

    // ---- Lossy-link comparison of the single stream and per-frame streams ----

    const LOSSY_FRAMES: u32 = 240;
    const LOSSY_FPS_MS: u64 = 16;

    fn timed_frame(frame_id: u32, key: bool, size: usize, sent_us: i64) -> Vec<u8> {
        let mut bytes = Vec::with_capacity(FRAME_HEADER + size);
        bytes.extend_from_slice(&FRAME_MAGIC.to_le_bytes());
        bytes.push(2);
        bytes.push(if key { FRAME_FLAG_KEY } else { 0 });
        bytes.push(0);
        bytes.push(0);
        bytes.extend_from_slice(&0u16.to_le_bytes());
        bytes.extend_from_slice(&0u16.to_le_bytes());
        bytes.extend_from_slice(&(size as u32).to_le_bytes());
        bytes.extend_from_slice(&frame_id.to_le_bytes());
        bytes.extend_from_slice(&sent_us.to_le_bytes());
        bytes.extend((0..size).map(|i| (i % 253) as u8));
        bytes
    }

    /// Forwards UDP between one client and `server`, with a fixed delay each
    /// way and bursty loss once the handshake is done. Packets leave one at a
    /// time from a queue, so the proxy itself never overflows a socket buffer.
    ///
    /// With `rate_bps` above zero, the direction toward the client is a
    /// bottleneck of that rate with 100 ms of queue; a packet that would wait
    /// longer is dropped, the way a router's full queue drops it.
    async fn lossy_proxy(server: SocketAddr, delay: Duration, loss_permille: u64, rate_bps: u64) -> SocketAddr {
        let std_socket = UdpSocket::bind("127.0.0.1:0").unwrap();
        widen_buffers(&std_socket);
        std_socket.set_nonblocking(true).unwrap();
        let socket = Arc::new(tokio::net::UdpSocket::from_std(std_socket).unwrap());
        let addr = socket.local_addr().unwrap();
        let (queue_tx, mut queue_rx) =
            tokio::sync::mpsc::unbounded_channel::<(tokio::time::Instant, SocketAddr, Vec<u8>)>();
        let out = Arc::clone(&socket);
        tokio::spawn(async move {
            while let Some((at, to, packet)) = queue_rx.recv().await {
                tokio::time::sleep_until(at).await;
                for _ in 0..50 {
                    match out.send_to(&packet, to).await {
                        Ok(_) => break,
                        // macOS answers a full send buffer with ENOBUFS.
                        Err(_) => tokio::time::sleep(Duration::from_micros(200)).await,
                    }
                }
            }
        });
        tokio::spawn(async move {
            let mut client: Option<SocketAddr> = None;
            let mut seen = 0u64;
            let mut rng = 0x2545_F491_4F6C_DD1Du64;
            let mut burst = false;
            let mut buf = vec![0u8; 2048];
            let mut free_at = tokio::time::Instant::now();
            loop {
                let Ok((size, from)) = socket.recv_from(&mut buf).await else { return };
                let to = if from == server {
                    match client { Some(c) => c, None => continue }
                } else {
                    client = Some(from);
                    server
                };
                seen += 1;
                rng ^= rng << 13;
                rng ^= rng >> 7;
                rng ^= rng << 17;
                let roll = rng % 1000;
                // A drop is followed by another drop half the time, so the
                // average loss is about `loss_permille`, in bursts.
                let drop = seen > 60 && if burst { roll < 500 } else { roll < loss_permille / 2 };
                burst = drop;
                if drop {
                    continue;
                }
                let now = tokio::time::Instant::now();
                let mut leaves = now;
                if rate_bps > 0 && from == server {
                    let start = free_at.max(now);
                    if start.duration_since(now) > Duration::from_millis(100) {
                        continue;
                    }
                    free_at = start + Duration::from_nanos(size as u64 * 8 * 1_000_000_000 / rate_bps);
                    leaves = free_at;
                }
                let _ = queue_tx.send((leaves + delay, to, buf[..size].to_vec()));
            }
        });
        addr
    }

    #[derive(Debug)]
    struct LossyResult {
        per_frame: bool,
        shown: usize,
        skipped: usize,
        key_requests: usize,
        longest_freeze_ms: u128,
        p95_latency_ms: u128,
    }

    #[derive(Clone, Copy, Debug)]
    struct Link {
        loss_permille: u64,
        delta: usize,
        key: usize,
    }

    const EVERYDAY: Link = Link { loss_permille: 10, delta: 6_000, key: 30_000 };

    async fn lossy_run(client_alpn: Vec<Vec<u8>>, server_alpn: Vec<Vec<u8>>, link: Link) -> LossyResult {
        use crate::frames::{Kind, Splitter};
        let start = std::time::Instant::now();
        let now_us = move || start.elapsed().as_micros() as i64;

        // Sharer: the "encoder" writes records into the local pipe the bridge reads.
        let encoder_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let encoder_addr = encoder_listener.local_addr().unwrap();
        let key_requests = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let requests = Arc::clone(&key_requests);
        let encoder = tokio::spawn(async move {
            let stream = tokio::net::TcpStream::connect(encoder_addr).await.unwrap();
            let (mut back, mut out) = stream.into_split();
            let want_key = Arc::new(AtomicBool::new(false));
            let flag = Arc::clone(&want_key);
            tokio::spawn(async move {
                let mut buf = [0u8; 64];
                while let Ok(size) = back.read(&mut buf).await {
                    if size == 0 { break; }
                    requests.fetch_add(size, Ordering::Relaxed);
                    flag.store(true, Ordering::Release);
                }
            });
            let mut tick = tokio::time::interval(Duration::from_millis(LOSSY_FPS_MS));
            for id in 0..LOSSY_FRAMES {
                tick.tick().await;
                let key = id % 60 == 0 || want_key.swap(false, Ordering::AcqRel);
                let size = if key { link.key } else { link.delta };
                if out.write_all(&timed_frame(id, key, size, now_us())).await.is_err() {
                    return;
                }
            }
            tokio::time::sleep(Duration::from_millis(1500)).await;
        });
        let (encoder_tcp, _) = encoder_listener.accept().await.unwrap();

        // Watcher: the "player" checks continuity the way the desktop watcher does.
        let player_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let player_addr = player_listener.local_addr().unwrap();
        let player = tokio::spawn(async move {
            let (stream, _) = player_listener.accept().await.unwrap();
            let (mut input, mut ask) = stream.into_split();
            let mut splitter = Splitter::default();
            let mut next: Option<u32> = None;
            let mut last_ask: Option<std::time::Instant> = None;
            let mut shown_at: Vec<std::time::Instant> = Vec::new();
            let mut latencies: Vec<u128> = Vec::new();
            let mut skipped = 0usize;
            let mut buf = vec![0u8; 64 * 1024];
            let deadline = tokio::time::Instant::now() + Duration::from_millis(LOSSY_FRAMES as u64 * LOSSY_FPS_MS + 2500);
            loop {
                let read = tokio::time::timeout_at(deadline, input.read(&mut buf)).await;
                let Ok(Ok(size)) = read else { break };
                if size == 0 { break; }
                splitter.push(&buf[..size]);
                while let Some(record) = splitter.next_record() {
                    if record.kind == Kind::Audio { continue; }
                    let key = record.kind == Kind::Key;
                    let follows = match next { Some(expected) => record.frame_id == expected, None => key };
                    if !key && !follows {
                        skipped += 1;
                        if last_ask.map_or(true, |at| at.elapsed() > Duration::from_millis(ask_gap_ms())) {
                            let _ = ask.write_all(&[1]).await;
                            last_ask = Some(std::time::Instant::now());
                        }
                        continue;
                    }
                    next = Some(record.frame_id.wrapping_add(1));
                    let sent = i64::from_le_bytes(record.bytes[20..28].try_into().unwrap());
                    latencies.push(((now_us() - sent).max(0) / 1000) as u128);
                    shown_at.push(std::time::Instant::now());
                }
            }
            let longest = shown_at.windows(2).map(|w| w[1].duration_since(w[0]).as_millis()).max().unwrap_or(0);
            latencies.sort_unstable();
            let p95 = latencies.get(latencies.len() * 95 / 100).copied().unwrap_or(0);
            (shown_at.len(), skipped, longest, p95)
        });

        // QUIC between the two, through the lossy proxy.
        let identity = make_cert().unwrap();
        let expected = identity.cert.clone();
        let server_socket = UdpSocket::bind("127.0.0.1:0").unwrap();
        widen_buffers(&server_socket);
        let server_addr = server_socket.local_addr().unwrap();
        let proxy = lossy_proxy(server_addr, Duration::from_millis(20), link.loss_permille, 0).await;
        let (negotiated_tx, negotiated_rx) = tokio::sync::oneshot::channel();
        let host = tokio::spawn(async move {
            let provider = provider();
            let cert = CertificateDer::from(identity.cert.clone());
            let key = PrivateKeyDer::Pkcs8(PrivatePkcs8KeyDer::from(identity.key.clone()));
            let mut crypto = rustls::ServerConfig::builder_with_provider(provider)
                .with_safe_default_protocol_versions().unwrap()
                .with_no_client_auth()
                .with_single_cert(vec![cert], key).unwrap();
            crypto.alpn_protocols = server_alpn;
            let mut server = quinn::ServerConfig::with_crypto(Arc::new(
                quinn::crypto::rustls::QuicServerConfig::try_from(crypto).unwrap(),
            ));
            server.transport_config(transport());
            let endpoint = quinn::Endpoint::new(
                quinn::EndpointConfig::default(), Some(server), server_socket,
                quinn::default_runtime().unwrap(),
            ).unwrap();
            let connection = endpoint.accept().await.unwrap().await.unwrap();
            let probe = connection.clone();
            tokio::spawn(async move {
                tokio::time::sleep(Duration::from_millis(LOSSY_FRAMES as u64 * LOSSY_FPS_MS)).await;
                let stats = probe.stats();
                if std::env::var("LOSSY_STATS").is_ok() {
                    println!(
                        "  sender quic: rtt {:?} cwnd {} lost_pkts {} sent_pkts {} congestion_events {} udp_tx {}",
                        stats.path.rtt, stats.path.cwnd, stats.path.lost_packets, stats.path.sent_packets,
                        stats.path.congestion_events, stats.udp_tx.bytes
                    );
                }
            });
            let per_frame = crate::frames::negotiated(&connection);
            let _ = negotiated_tx.send(per_frame);
            let (mut send, recv) = connection.open_bi().await.unwrap();
            if per_frame {
                send.write_all(&[crate::frames::HELLO]).await.unwrap();
                crate::frames::send(encoder_tcp, Vec::new(), connection, send, recv).await;
            } else {
                let _keep = connection;
                bridge(encoder_tcp, send, recv, None).await;
            }
            drop(endpoint);
        });

        let client_socket = UdpSocket::bind("127.0.0.1:0").unwrap();
        widen_buffers(&client_socket);
        let mut endpoint = client_endpoint_with(client_socket, expected, client_alpn).unwrap();
        let connection = connect_with_retry(&endpoint, proxy, Duration::from_secs(5)).await.unwrap();
        let (send, recv) = connection.accept_bi().await.unwrap();
        let local = tokio::net::TcpStream::connect(player_addr).await.unwrap();
        let per_frame_client = crate::frames::negotiated(&connection);
        let watcher = tokio::spawn(async move {
            if per_frame_client {
                crate::frames::receive(local, connection, send, recv).await;
            } else {
                bridge(local, send, recv, None).await;
            }
        });

        let (shown, skipped, longest, p95) = player.await.unwrap();
        let per_frame = negotiated_rx.await.unwrap();
        assert_eq!(per_frame, per_frame_client, "both ends must agree on the path");
        encoder.abort();
        host.abort();
        watcher.abort();
        LossyResult {
            per_frame,
            shown,
            skipped,
            key_requests: key_requests.load(Ordering::Relaxed),
            longest_freeze_ms: longest,
            p95_latency_ms: p95,
        }
    }

    fn ask_gap_ms() -> u64 {
        std::env::var("ASK_GAP_MS").ok().and_then(|v| v.parse().ok()).unwrap_or(200)
    }

    fn both() -> Vec<Vec<u8>> {
        vec![crate::frames::ALPN_FRAMES.to_vec(), crate::frames::ALPN_LEGACY.to_vec()]
    }

    fn legacy() -> Vec<Vec<u8>> {
        vec![crate::frames::ALPN_LEGACY.to_vec()]
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn per_frame_streams_on_a_lossy_link() {
        let new = lossy_run(both(), both(), EVERYDAY).await;
        let old = lossy_run(legacy(), legacy(), EVERYDAY).await;
        println!("new path: {new:?}");
        println!("old path: {old:?}");
        assert!(new.per_frame && !old.per_frame);
        // Both paths keep the picture moving. `lossy_survey` compares them.
        assert!(new.shown > 0 && old.shown > 0, "{new:?} {old:?}");
        // A skipped frame is followed by a keyframe request.
        if new.skipped > 0 {
            assert!(new.key_requests > 0, "{new:?}");
        }
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn new_sharer_and_old_watcher_fall_back_to_one_stream() {
        let mixed = lossy_run(legacy(), both(), EVERYDAY).await;
        assert!(!mixed.per_frame);
        assert!(mixed.shown > 0, "{mixed:?}");
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn old_sharer_and_new_watcher_fall_back_to_one_stream() {
        let mixed = lossy_run(both(), legacy(), EVERYDAY).await;
        assert!(!mixed.per_frame);
        assert!(mixed.shown > 0, "{mixed:?}");
    }

    // ---- The real picture sender and bitrate control on a lossy link ----

    #[derive(Debug)]
    struct PacedResult {
        shown: usize,
        gaps: usize,
        longest_freeze_ms: u128,
        p95_latency_ms: u128,
        /// The last half of the run, after the bitrate has had time to settle.
        settled_p95_ms: u128,
        settled_shown: usize,
        final_kbps: u64,
    }

    /// Shares for `seconds` at 60 fps through `PictureSender`, the sharing
    /// bridge and QUIC, over a 40 ms link with bursty loss. With `adaptive`
    /// the encoder follows `PictureAdapt` and the link meter the way the
    /// share loop does; without it the bitrate stays at `cap_kbps`.
    /// `link_kbps` is the bottleneck toward the watcher, zero for none.
    async fn paced_run(loss_permille: u64, link_kbps: u64, cap_kbps: u32, adaptive: bool, seconds: u64) -> PacedResult {
        use crate::adapt::PictureAdapt;
        use crate::frames::{Kind, Splitter};
        use crate::link::LinkMeter;
        use crate::picture::PictureSender;
        let start = std::time::Instant::now();
        let now_us = move || start.elapsed().as_micros() as i64;
        let meter: &'static LinkMeter = Box::leak(Box::new(LinkMeter::new()));
        let run = Duration::from_secs(seconds);

        let encoder_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let encoder_addr = encoder_listener.local_addr().unwrap();
        let final_kbps = Arc::new(std::sync::atomic::AtomicU64::new(0));
        let final_out = Arc::clone(&final_kbps);
        let encoder = std::thread::spawn(move || {
            let picture = PictureSender::connect(encoder_addr).unwrap();
            let mut adapt = PictureAdapt::new(cap_kbps, 60);
            let mut bps = u64::from(cap_kbps) * 1000;
            let mut fps = 60u64;
            let mut encoded = 0u64;
            let mut last_sent = 0u64;
            let mut last_skipped = 0u64;
            let mut second = std::time::Instant::now();
            let mut next_key = true;
            let began = std::time::Instant::now();
            let mut frame = 0u64;
            while began.elapsed() < run {
                let due = began + Duration::from_micros(frame * 16_667);
                if let Some(wait) = due.checked_duration_since(std::time::Instant::now()) {
                    std::thread::sleep(wait);
                }
                frame += 1;
                if adaptive {
                    if let Some(link) = meter.take() {
                        let pace = adapt.fit(link);
                        bps = pace.bps;
                        fps = u64::from(pace.fps);
                    }
                }
                // A lower frame rate is every second or fourth capture.
                if frame % (60 / fps.max(1)).max(1) != 0 {
                    continue;
                }
                let key = next_key || frame % 60 == 0 || picture.take_keyframe();
                next_key = false;
                let delta = (bps / 8 / fps) as usize;
                let size = if key { delta * 5 } else { delta * 9 / 10 };
                let payload: Vec<u8> = (0..size).map(|i| (i % 251) as u8).collect();
                picture.offer(&payload, key, now_us(), None);
                encoded += 1;
                if second.elapsed() >= Duration::from_secs(1) {
                    second = std::time::Instant::now();
                    let sent = picture.sent() - last_sent;
                    let skipped = picture.skipped() - last_skipped;
                    last_sent = picture.sent();
                    last_skipped = picture.skipped();
                    let pace = adapt.observe(encoded, sent, skipped);
                    encoded = 0;
                    if adaptive {
                        bps = pace.bps;
                        fps = u64::from(pace.fps);
                    }
                }
            }
            final_out.store(bps / 1000, Ordering::Relaxed);
            std::thread::sleep(Duration::from_millis(1500));
        });
        let (encoder_tcp, _) = encoder_listener.accept().await.unwrap();

        let player_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let player_addr = player_listener.local_addr().unwrap();
        let player = tokio::spawn(async move {
            let (stream, _) = player_listener.accept().await.unwrap();
            let (mut input, mut ask) = stream.into_split();
            let mut splitter = Splitter::default();
            let mut next: Option<u32> = None;
            let mut last_ask: Option<std::time::Instant> = None;
            let mut shown: Vec<(std::time::Instant, u128)> = Vec::new();
            let mut gaps = 0usize;
            let mut buf = vec![0u8; 64 * 1024];
            let deadline = tokio::time::Instant::now() + run + Duration::from_millis(2500);
            loop {
                let Ok(Ok(size)) = tokio::time::timeout_at(deadline, input.read(&mut buf)).await else { break };
                if size == 0 { break; }
                splitter.push(&buf[..size]);
                while let Some(record) = splitter.next_record() {
                    if record.kind == Kind::Audio { continue; }
                    let key = record.kind == Kind::Key;
                    let follows = match next { Some(expected) => record.frame_id == expected, None => key };
                    if !key && !follows {
                        gaps += 1;
                        if last_ask.map_or(true, |at| at.elapsed() > Duration::from_millis(200)) {
                            let _ = ask.write_all(&[1]).await;
                            last_ask = Some(std::time::Instant::now());
                        }
                        next = None;
                        continue;
                    }
                    next = Some(record.frame_id.wrapping_add(1));
                    let sent = i64::from_le_bytes(record.bytes[20..28].try_into().unwrap());
                    shown.push((std::time::Instant::now(), ((now_us() - sent).max(0) / 1000) as u128));
                }
            }
            (shown, gaps)
        });

        let identity = make_cert().unwrap();
        let expected = identity.cert.clone();
        let server_socket = UdpSocket::bind("127.0.0.1:0").unwrap();
        widen_buffers(&server_socket);
        let server_addr = server_socket.local_addr().unwrap();
        let proxy = lossy_proxy(server_addr, Duration::from_millis(20), loss_permille, link_kbps * 1000).await;
        let host = tokio::spawn(async move {
            let endpoint = server_endpoint(server_socket, &identity).unwrap();
            let connection = endpoint.accept().await.unwrap().await.unwrap();
            let (send, recv) = connection.open_bi().await.unwrap();
            bridge(encoder_tcp, send, recv, Some(Sharing { connection, meter })).await;
            drop(endpoint);
        });
        let client_socket = UdpSocket::bind("127.0.0.1:0").unwrap();
        widen_buffers(&client_socket);
        let mut endpoint = client_endpoint(client_socket, expected).unwrap();
        let connection = connect_with_retry(&endpoint, proxy, Duration::from_secs(5)).await.unwrap();
        let (send, recv) = connection.accept_bi().await.unwrap();
        let local = tokio::net::TcpStream::connect(player_addr).await.unwrap();
        let watcher = tokio::spawn(async move {
            let _keep = connection;
            bridge(local, send, recv, None).await;
        });

        let (shown, gaps) = player.await.unwrap();
        tokio::task::spawn_blocking(move || encoder.join().unwrap()).await.unwrap();
        host.abort();
        watcher.abort();
        let p95 = |mut values: Vec<u128>| {
            values.sort_unstable();
            values.get(values.len() * 95 / 100).copied().unwrap_or(0)
        };
        let half = start + run / 2;
        let settled: Vec<u128> = shown.iter().filter(|(at, _)| *at >= half).map(|(_, ms)| *ms).collect();
        PacedResult {
            shown: shown.len(),
            gaps,
            longest_freeze_ms: shown.windows(2).map(|w| w[1].0.duration_since(w[0].0).as_millis()).max().unwrap_or(0),
            p95_latency_ms: p95(shown.iter().map(|(_, ms)| *ms).collect()),
            settled_shown: settled.len(),
            settled_p95_ms: p95(settled),
            final_kbps: final_kbps.load(Ordering::Relaxed),
        }
    }

    /// On a link that cannot carry the chosen bitrate, following the link
    /// keeps the picture near live; holding the bitrate lets it fall behind.
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn the_bitrate_follows_a_slow_link() {
        let fixed = paced_run(5, 5_000, 8_000, false, 10).await;
        let adaptive = paced_run(5, 5_000, 8_000, true, 10).await;
        println!("fixed:    {fixed:?}");
        println!("adaptive: {adaptive:?}");
        assert!(adaptive.final_kbps < 8_000, "{adaptive:?}");
        assert!(adaptive.settled_p95_ms < fixed.settled_p95_ms, "{adaptive:?} {fixed:?}");
        assert!(adaptive.settled_shown > 0, "{adaptive:?}");
    }

    /// A clean link keeps the chosen bitrate.
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn a_clean_link_keeps_the_chosen_bitrate() {
        let clean = paced_run(0, 0, 4_000, true, 6).await;
        println!("clean: {clean:?}");
        assert_eq!(clean.final_kbps, 4_000, "{clean:?}");
        assert!(clean.settled_p95_ms < 300, "{clean:?}");
    }

    /// Not a check: the real sender with and without bitrate control.
    /// `cargo test --release --lib paced_survey -- --ignored --nocapture`
    /// `PACED_LOSS=0,10` picks loss rates (per mille), `PACED_LINK_KBPS` the
    /// bottleneck (default 6000, zero for none), `YATAI_CC=cubic` the old
    /// congestion controller.
    ///
    /// Result on 2026-12-12, 6 Mbps link, 40 ms RTT, p95 delay over the last
    /// six seconds of twelve, choice of 20 Mbps:
    ///   no loss: fixed 3.1 s, following the link 0.05-0.35 s
    ///   1% loss: fixed 3.3-4.3 s, following the link with Cubic 1.8-2.4 s,
    ///            with BBR 0.05-0.07 s
    /// Without a bottleneck the chosen 20 Mbps is kept.
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    #[ignore]
    async fn paced_survey() {
        let losses: Vec<u64> = std::env::var("PACED_LOSS")
            .ok()
            .map(|v| v.split(',').filter_map(|x| x.parse().ok()).collect())
            .unwrap_or_else(|| vec![0, 5, 10, 20, 40]);
        // Zero is a link with loss and no speed limit.
        let link_kbps: u64 = std::env::var("PACED_LINK_KBPS").ok().and_then(|v| v.parse().ok()).unwrap_or(6_000);
        for loss in losses {
            for cap in [4_000u32, 8_000, 20_000] {
                let fixed = paced_run(loss, link_kbps, cap, false, 12).await;
                let adaptive = paced_run(loss, link_kbps, cap, true, 12).await;
                println!(
                    "link {:>2} Mbps loss {:>4.1}% cap {:>2} Mbps | fixed: shown {:>3} gaps {:>3} freeze {:>4} ms p95 {:>5} ms settled p95 {:>5} ms | adaptive: shown {:>3} gaps {:>3} freeze {:>4} ms p95 {:>5} ms settled p95 {:>5} ms end {:>5} kbps",
                    link_kbps / 1000, loss as f64 / 10.0, cap / 1000,
                    fixed.shown, fixed.gaps, fixed.longest_freeze_ms, fixed.p95_latency_ms, fixed.settled_p95_ms,
                    adaptive.shown, adaptive.gaps, adaptive.longest_freeze_ms, adaptive.p95_latency_ms, adaptive.settled_p95_ms,
                    adaptive.final_kbps
                );
            }
        }
    }

    /// Not a check: prints both paths across loss rates and bitrates.
    /// `cargo test --release --lib lossy_survey -- --ignored --nocapture`
    ///
    /// 40 ms RTT, bursty loss, no bitrate adaptation in the test encoder.
    /// Result on 2026-12-12: at 0-1% loss and ~2 Mbps the two paths match.
    /// Where the bitrate is above what the loss lets QUIC carry, per-frame
    /// streams show fewer frames with longer freezes (1% loss, ~5 Mbps:
    /// 124 vs 237 frames shown, 1.1 s vs 0.2 s freeze), while the single
    /// stream shows every frame 2-4 s late. Per-frame streams only pay off once
    /// the bitrate follows the link, which is why production keeps the single stream.
    /// Those numbers were taken with Cubic, before BBR became the default.
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    #[ignore]
    async fn lossy_survey() {
        for loss in [0u64, 5, 10, 20, 40] {
            for (delta, key) in [(4_000usize, 20_000usize), (10_000, 50_000)] {
                let link = Link { loss_permille: loss, delta, key };
                let new = lossy_run(both(), both(), link).await;
                let old = lossy_run(legacy(), legacy(), link).await;
                println!(
                    "loss {:>4.1}% ~{:>2} Mbps | new: shown {:>3} skip {:>3} keyreq {:>2} freeze {:>4} ms p95 {:>5} ms | old: shown {:>3} freeze {:>4} ms p95 {:>5} ms",
                    loss as f64 / 10.0, delta * 8 * 60 / 1_000_000, new.shown, new.skipped, new.key_requests,
                    new.longest_freeze_ms, new.p95_latency_ms, old.shown, old.longest_freeze_ms, old.p95_latency_ms
                );
            }
        }
    }
}
