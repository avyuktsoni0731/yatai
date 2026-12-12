//! Direct picture path, one QUIC stream per frame.
//!
//! The older path copied every frame onto one ordered stream. A lost packet
//! then held back every frame behind it until it was resent, so a lossy link
//! froze the picture. Here each frame is its own unidirectional stream. A lost
//! packet delays only its own frame. The watcher puts frames back in order and
//! waits a short, RTT-based time for a missing one. Past that it moves on, the
//! player sees the gap in `frame_id`, and asks for a keyframe on the control
//! stream, as it already does.
//!
//! Both ends must agree. The QUIC handshake offers [`ALPN_FRAMES`] first and
//! [`ALPN_LEGACY`] second; a build that only knows the legacy name settles on
//! it, and both sides keep the single ordered stream.
//!
//! The local pipes on either end are unchanged: the same 28-byte records go in
//! on the sender and come out on the watcher.

use std::collections::BTreeMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;

use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::sync::mpsc;
use tokio::time::Instant;

pub const ALPN_FRAMES: &[u8] = b"yatai-frames";
pub const ALPN_LEGACY: &[u8] = b"dcmax";

/// Written once on the control stream so the watcher's `accept_bi` returns.
/// The legacy path makes the stream visible with the first picture bytes.
pub const HELLO: u8 = 0xF1;

const HEADER: usize = 28;
const MAGIC: u32 = 0x4443_4D58;
const FLAG_KEY: u8 = 0x01;
const FLAG_AUDIO: u8 = 0x02;
const MAX_PAYLOAD: usize = 8 * 1024 * 1024;

/// Desktop audio goes ahead of the picture. All video shares one priority and,
/// with send fairness off, leaves in the order it was written, so on a healthy
/// link frames arrive in order and none is skipped.
const PRIORITY_AUDIO: i32 = 1;
const PRIORITY_VIDEO: i32 = 0;

/// Sent streams are remembered this long so a newer keyframe can cancel the
/// ones still queued. Anything older has been delivered or given up on.
const INFLIGHT_KEEP: Duration = Duration::from_secs(2);

/// How long the watcher waits for a missing frame before skipping it.
const WAIT_MIN: Duration = Duration::from_millis(150);
const WAIT_MAX: Duration = Duration::from_millis(800);
/// Frames held back behind a missing one. Past this the gap is skipped at once.
const PENDING_CAP: usize = 120;

/// What the real app offers in the QUIC handshake. Per-frame streams are
/// implemented and tested but not offered yet: on a link slower than the
/// chosen bitrate they skip more frames than the single stream loses to delay,
/// because every skip costs a keyframe. They need bitrate that follows the link
/// first. See `direct::tests::lossy_survey` for the numbers.
pub fn production_alpn() -> Vec<Vec<u8>> {
    vec![ALPN_LEGACY.to_vec()]
}

/// The connection agreed on per-frame streams.
pub fn negotiated(connection: &quinn::Connection) -> bool {
    connection
        .handshake_data()
        .and_then(|data| data.downcast::<quinn::crypto::rustls::HandshakeData>().ok())
        .and_then(|data| data.protocol)
        .is_some_and(|protocol| protocol == ALPN_FRAMES)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Kind {
    Key,
    Delta,
    Audio,
}

/// One whole record, header included, as it travels on the local pipes.
#[derive(Debug, Clone)]
pub struct Record {
    pub kind: Kind,
    pub frame_id: u32,
    pub bytes: Vec<u8>,
}

impl Record {
    pub fn parse(bytes: Vec<u8>) -> Option<Self> {
        if bytes.len() < HEADER {
            return None;
        }
        if u32::from_le_bytes(bytes[0..4].try_into().ok()?) != MAGIC {
            return None;
        }
        let len = u32::from_le_bytes(bytes[12..16].try_into().ok()?) as usize;
        if len == 0 || len > MAX_PAYLOAD || bytes.len() != HEADER + len {
            return None;
        }
        let flags = bytes[5];
        let kind = if flags & FLAG_AUDIO != 0 {
            Kind::Audio
        } else if flags & FLAG_KEY != 0 {
            Kind::Key
        } else {
            Kind::Delta
        };
        let frame_id = u32::from_le_bytes(bytes[16..20].try_into().ok()?);
        Some(Self { kind, frame_id, bytes })
    }
}

/// Splits the local byte pipe into whole records. Bytes that are not a record
/// are skipped until the next magic word, the same way the player resyncs.
#[derive(Default)]
pub struct Splitter {
    buf: Vec<u8>,
}

impl Splitter {
    pub fn push(&mut self, bytes: &[u8]) {
        self.buf.extend_from_slice(bytes);
    }

    pub fn next_record(&mut self) -> Option<Record> {
        loop {
            let magic = MAGIC.to_le_bytes();
            let Some(at) = self.buf.windows(4).position(|word| word == magic) else {
                // Keep a possible partial magic word at the end.
                let keep = self.buf.len().min(3);
                self.buf.drain(..self.buf.len() - keep);
                return None;
            };
            if at > 0 {
                self.buf.drain(..at);
            }
            if self.buf.len() < HEADER {
                return None;
            }
            let len = u32::from_le_bytes(self.buf[12..16].try_into().unwrap()) as usize;
            if len == 0 || len > MAX_PAYLOAD {
                self.buf.drain(..1);
                continue;
            }
            if self.buf.len() < HEADER + len {
                return None;
            }
            let bytes: Vec<u8> = self.buf.drain(..HEADER + len).collect();
            match Record::parse(bytes) {
                Some(record) => return Some(record),
                None => continue,
            }
        }
    }
}

/// Sender side. Reads records from the local picture pipe and sends each on
/// its own stream. Keyframe requests from the watcher come back on `control_recv`
/// and are written to the local pipe, where the picture sender already reads them.
pub async fn send(
    local: tokio::net::TcpStream,
    prelude: Vec<u8>,
    connection: quinn::Connection,
    control_send: quinn::SendStream,
    mut control_recv: quinn::RecvStream,
) {
    local.set_nodelay(true).ok();
    let (mut reader, mut writer) = local.into_split();
    // `control_send` already carried [`HELLO`]; the caller wrote it so a dead
    // connection can still fall back to the screen track.
    let _keep_open = control_send;

    let to_remote = async {
        let mut splitter = Splitter::default();
        splitter.push(&prelude);
        let mut inflight: Vec<Inflight> = Vec::new();
        let mut buf = vec![0u8; 64 * 1024];
        let mut sent = 0u64;
        let mut cancelled = 0u64;
        'pipe: loop {
            while let Some(record) = splitter.next_record() {
                let now = Instant::now();
                if record.kind == Kind::Key {
                    // Frames before this keyframe only lead up to it. One that
                    // is still unacknowledged after two round trips is stuck
                    // behind loss or a full link; cancel it so the keyframe gets
                    // the bandwidth. A frame sent a moment ago is left alone, so
                    // a healthy link never loses a frame to this.
                    let stale = stale_after(connection.rtt());
                    for item in inflight.iter_mut() {
                        if item.kind != Kind::Audio
                            && !item.acked.load(Ordering::Acquire)
                            && now.duration_since(item.at) > stale
                            && item.stream.reset(0u32.into()).is_ok()
                        {
                            cancelled += 1;
                        }
                    }
                }
                inflight.retain(|item| {
                    !item.acked.load(Ordering::Acquire) && now.duration_since(item.at) < INFLIGHT_KEEP
                });
                let mut stream = match connection.open_uni().await {
                    Ok(stream) => stream,
                    Err(err) => {
                        log_line(&format!("picture frames: connection closed ({err})"));
                        break 'pipe;
                    }
                };
                let priority = if record.kind == Kind::Audio { PRIORITY_AUDIO } else { PRIORITY_VIDEO };
                let _ = stream.set_priority(priority);
                if stream.write_all(&record.bytes).await.is_err() || stream.finish().is_err() {
                    log_line("picture frames: send stopped");
                    break 'pipe;
                }
                if sent == 0 {
                    log_line("picture frames: sending one stream per frame");
                }
                sent += 1;
                if sent % 600 == 0 && cancelled > 0 {
                    log_line(&format!("picture frames: {cancelled} queued frames cancelled by newer keyframes"));
                    cancelled = 0;
                }
                let acked = Arc::new(AtomicBool::new(false));
                let done = Arc::clone(&acked);
                let stopped = stream.stopped();
                tokio::spawn(async move {
                    let _ = stopped.await;
                    done.store(true, Ordering::Release);
                });
                inflight.push(Inflight {
                    at: Instant::now(),
                    kind: record.kind,
                    acked,
                    stream,
                });
            }
            match reader.read(&mut buf).await {
                Ok(0) | Err(_) => break,
                Ok(size) => splitter.push(&buf[..size]),
            }
        }
    };

    let to_local = async {
        let mut buf = [0u8; 256];
        loop {
            match control_recv.read(&mut buf).await {
                Ok(Some(size)) if size > 0 => {
                    if writer.write_all(&buf[..size]).await.is_err() {
                        break;
                    }
                }
                _ => break,
            }
        }
    };

    tokio::select! {
        _ = to_remote => {}
        _ = to_local => {}
    }
    connection.close(0u32.into(), b"share ended");
}

/// Watcher side. Takes each frame stream as it arrives, puts video back in
/// order, and writes records to the local player. Keyframe requests from the
/// player go back on `control_send`.
pub async fn receive(
    local: tokio::net::TcpStream,
    connection: quinn::Connection,
    mut control_send: quinn::SendStream,
    mut control_recv: quinn::RecvStream,
) {
    local.set_nodelay(true).ok();
    let (mut reader, mut writer) = local.into_split();
    let mut hello = [0u8; 1];
    if control_recv.read_exact(&mut hello).await.is_err() || hello[0] != HELLO {
        log_line("picture frames: the sharer did not open the control stream");
        return;
    }

    let (tx, mut rx) = mpsc::unbounded_channel::<Record>();
    let accept = {
        let connection = connection.clone();
        async move {
            while let Ok(mut stream) = connection.accept_uni().await {
                let tx = tx.clone();
                tokio::spawn(async move {
                    // A reset or closed stream is a frame that will not come.
                    // The orderer notices the gap and moves on.
                    if let Ok(bytes) = stream.read_to_end(HEADER + MAX_PAYLOAD).await {
                        if let Some(record) = Record::parse(bytes) {
                            let _ = tx.send(record);
                        }
                    }
                });
            }
        }
    };

    let deliver = async {
        let mut order = Orderer::default();
        let mut written = 0u64;
        loop {
            let wait = wait_for(connection.rtt());
            let deadline = order.deadline(wait);
            let ready = tokio::select! {
                record = rx.recv() => {
                    let Some(record) = record else { break };
                    order.take(record, Instant::now())
                }
                _ = sleep_until_opt(deadline) => order.skip_gap(Instant::now()),
            };
            for record in ready {
                if writer.write_all(&record.bytes).await.is_err() {
                    return;
                }
                if written == 0 {
                    log_line("picture frames: receiving one stream per frame");
                }
                written += 1;
            }
            if order.skipped_total > 0 && order.skipped_total % 30 == 0 && order.skip_logged != order.skipped_total {
                order.skip_logged = order.skipped_total;
                log_line(&format!(
                    "picture frames: {} frames skipped after waiting {} ms (rtt {} ms)",
                    order.skipped_total,
                    wait.as_millis(),
                    connection.rtt().as_millis()
                ));
            }
        }
    };

    let to_remote = async {
        let mut buf = [0u8; 256];
        loop {
            match reader.read(&mut buf).await {
                Ok(0) | Err(_) => break,
                Ok(size) => {
                    if control_send.write_all(&buf[..size]).await.is_err() {
                        break;
                    }
                }
            }
        }
    };

    tokio::select! {
        _ = accept => {}
        _ = deliver => {}
        _ = to_remote => {}
    }
    connection.close(0u32.into(), b"watch ended");
}

struct Inflight {
    at: Instant,
    kind: Kind,
    /// The watcher acknowledged every byte of this frame.
    acked: Arc<AtomicBool>,
    stream: quinn::SendStream,
}

/// A sent frame still unacknowledged after this long is stuck, not in transit.
/// Two round trips plus the peer's acknowledgement delay.
fn stale_after(rtt: Duration) -> Duration {
    rtt * 2 + Duration::from_millis(60)
}

/// Wait about four round trips: enough for QUIC to notice the loss and resend,
/// short enough that a frame that is not coming does not stall the picture.
fn wait_for(rtt: Duration) -> Duration {
    (rtt * 4 + Duration::from_millis(100)).clamp(WAIT_MIN, WAIT_MAX)
}

async fn sleep_until_opt(deadline: Option<Instant>) {
    match deadline {
        Some(at) => tokio::time::sleep_until(at).await,
        None => std::future::pending().await,
    }
}

/// Puts video records back in `frame_id` order. Audio passes straight through.
#[derive(Default)]
pub struct Orderer {
    next: Option<u32>,
    pending: BTreeMap<u32, Record>,
    /// When the oldest missing frame started holding others back.
    waiting_since: Option<Instant>,
    wait: Duration,
    pub skipped_total: u64,
    skip_logged: u64,
}

impl Orderer {
    pub fn deadline(&mut self, wait: Duration) -> Option<Instant> {
        self.wait = wait;
        self.waiting_since.map(|since| since + wait)
    }

    /// Accepts one record. Returns the records that can go to the player now.
    pub fn take(&mut self, record: Record, now: Instant) -> Vec<Record> {
        if record.kind == Kind::Audio {
            return vec![record];
        }
        let id = record.frame_id;
        let Some(next) = self.next else {
            // The first video record. The sender starts on a keyframe.
            self.next = Some(id.wrapping_add(1));
            let mut out = vec![record];
            self.flush(&mut out);
            return out;
        };
        let ahead = id.wrapping_sub(next) as i32;
        if ahead < 0 {
            // Arrived after its gap was skipped, or a duplicate.
            return Vec::new();
        }
        if ahead == 0 || record.kind == Kind::Key {
            if record.kind == Kind::Key && ahead > 0 {
                // A keyframe does not need the frames before it.
                self.skipped_total += u64::from(ahead as u32);
                self.pending.retain(|&pending, _| (pending.wrapping_sub(id) as i32) > 0);
            }
            self.next = Some(id.wrapping_add(1));
            let mut out = vec![record];
            self.flush(&mut out);
            self.rearm(now);
            return out;
        }
        self.pending.insert(id, record);
        if self.pending.len() > PENDING_CAP {
            return self.skip_gap(now);
        }
        if self.waiting_since.is_none() {
            self.waiting_since = Some(now);
        }
        Vec::new()
    }

    /// The missing frame did not come in time. Move on to the oldest one held.
    pub fn skip_gap(&mut self, now: Instant) -> Vec<Record> {
        let (Some(next), Some((&oldest, _))) = (self.next, self.pending.first_key_value()) else {
            self.waiting_since = None;
            return Vec::new();
        };
        self.skipped_total += u64::from(oldest.wrapping_sub(next));
        self.next = Some(oldest);
        let mut out = Vec::new();
        self.flush(&mut out);
        self.rearm(now);
        out
    }

    fn flush(&mut self, out: &mut Vec<Record>) {
        while let Some(next) = self.next {
            let Some(record) = self.pending.remove(&next) else { break };
            out.push(record);
            self.next = Some(next.wrapping_add(1));
        }
    }

    fn rearm(&mut self, now: Instant) {
        self.waiting_since = if self.pending.is_empty() { None } else { Some(now) };
    }
}

fn log_line(line: &str) {
    println!("{line}");
    crate::audio::session_log(line);
}

#[cfg(test)]
mod tests {
    use super::*;

    fn record(frame_id: u32, kind: Kind, size: usize) -> Vec<u8> {
        let flags = match kind {
            Kind::Key => FLAG_KEY,
            Kind::Delta => 0,
            Kind::Audio => FLAG_AUDIO,
        };
        let mut bytes = Vec::with_capacity(HEADER + size);
        bytes.extend_from_slice(&MAGIC.to_le_bytes());
        bytes.push(2);
        bytes.push(flags);
        bytes.push(0);
        bytes.push(0);
        bytes.extend_from_slice(&0u16.to_le_bytes());
        bytes.extend_from_slice(&0u16.to_le_bytes());
        bytes.extend_from_slice(&(size as u32).to_le_bytes());
        bytes.extend_from_slice(&frame_id.to_le_bytes());
        bytes.extend_from_slice(&0i64.to_le_bytes());
        bytes.extend((0..size).map(|i| (i % 251) as u8));
        bytes
    }

    fn rec(frame_id: u32, kind: Kind) -> Record {
        Record::parse(record(frame_id, kind, 10)).unwrap()
    }

    fn ids(records: &[Record]) -> Vec<u32> {
        records.iter().map(|r| r.frame_id).collect()
    }

    #[test]
    fn splitter_finds_records_across_chunks_and_junk() {
        let mut stream = vec![9, 9, 9];
        stream.extend(record(0, Kind::Key, 5000));
        stream.extend(record(1, Kind::Delta, 300));
        stream.extend(record(7, Kind::Audio, 40));
        let mut splitter = Splitter::default();
        let mut got = Vec::new();
        for chunk in stream.chunks(997) {
            splitter.push(chunk);
            while let Some(r) = splitter.next_record() {
                got.push((r.frame_id, r.kind, r.bytes.len()));
            }
        }
        assert_eq!(
            got,
            vec![(0, Kind::Key, HEADER + 5000), (1, Kind::Delta, HEADER + 300), (7, Kind::Audio, HEADER + 40)]
        );
    }

    #[test]
    fn orderer_restores_order() {
        let now = Instant::now();
        let mut order = Orderer::default();
        assert_eq!(ids(&order.take(rec(0, Kind::Key), now)), vec![0]);
        assert!(order.take(rec(2, Kind::Delta), now).is_empty());
        assert!(order.take(rec(3, Kind::Delta), now).is_empty());
        assert_eq!(ids(&order.take(rec(1, Kind::Delta), now)), vec![1, 2, 3]);
        assert_eq!(order.skipped_total, 0);
    }

    #[test]
    fn orderer_skips_a_missing_frame_after_the_wait() {
        let now = Instant::now();
        let mut order = Orderer::default();
        order.take(rec(0, Kind::Key), now);
        order.take(rec(2, Kind::Delta), now);
        order.take(rec(3, Kind::Delta), now);
        let deadline = order.deadline(Duration::from_millis(80)).unwrap();
        assert_eq!(deadline, now + Duration::from_millis(80));
        assert_eq!(ids(&order.skip_gap(deadline)), vec![2, 3]);
        assert_eq!(order.skipped_total, 1);
        // Frame 1 shows up late: it is dropped, not played out of order.
        assert!(order.take(rec(1, Kind::Delta), deadline).is_empty());
        assert_eq!(order.deadline(Duration::from_millis(80)), None);
    }

    #[test]
    fn keyframe_jumps_past_a_gap() {
        let now = Instant::now();
        let mut order = Orderer::default();
        order.take(rec(0, Kind::Key), now);
        order.take(rec(2, Kind::Delta), now);
        assert_eq!(ids(&order.take(rec(5, Kind::Key), now)), vec![5]);
        assert_eq!(ids(&order.take(rec(6, Kind::Delta), now)), vec![6]);
        assert_eq!(order.deadline(Duration::from_millis(80)), None);
    }

    #[test]
    fn audio_is_never_held() {
        let now = Instant::now();
        let mut order = Orderer::default();
        order.take(rec(0, Kind::Key), now);
        order.take(rec(2, Kind::Delta), now);
        assert_eq!(ids(&order.take(rec(40, Kind::Audio), now)), vec![40]);
    }

    #[test]
    fn wait_follows_rtt_within_bounds() {
        assert_eq!(wait_for(Duration::from_millis(1)), WAIT_MIN);
        assert_eq!(wait_for(Duration::from_millis(60)), Duration::from_millis(340));
        assert_eq!(wait_for(Duration::from_millis(500)), WAIT_MAX);
    }
}
