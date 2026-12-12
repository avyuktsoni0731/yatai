//! What the direct link can carry, measured on the sharer.
//!
//! The single QUIC stream never drops a frame, so a link slower than the
//! encoder shows up as a queue: the picture arrives later and later. The
//! queue is visible on the sharer as the bridge waiting for QUIC to take more
//! bytes. When that wait lasts, the rate QUIC is actually putting on the wire
//! is what the link carries, and the encoder is told to fit under it.

use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

/// How often the bridge looks at the link.
pub const SAMPLE: Duration = Duration::from_millis(250);
/// A window counts as backed up when the bridge waited this share of it.
const BACKED_UP_SHARE: f64 = 0.4;
/// Backed-up windows in a row before the link is reported. One keyframe can
/// back up a single window on a healthy link; a slow link keeps doing it.
const BACKED_UP_WINDOWS: u32 = 2;
const MIN_SEND_WINDOW: u64 = 128 * 1024;
const MAX_SEND_WINDOW: u64 = 1024 * 1024;

/// The lowest rate reported since the encoder last looked. One per share.
pub struct LinkMeter {
    lowest_bps: AtomicU64,
}

impl LinkMeter {
    pub const fn new() -> Self {
        Self {
            lowest_bps: AtomicU64::new(u64::MAX),
        }
    }

    pub fn report(&self, bps: u64) {
        self.lowest_bps.fetch_min(bps.max(1), Ordering::AcqRel);
    }

    pub fn take(&self) -> Option<u64> {
        let bps = self.lowest_bps.swap(u64::MAX, Ordering::AcqRel);
        (bps != u64::MAX).then_some(bps)
    }
}

/// The direct path of this app's share. The sharing bridge reports here and
/// the share loop reads it.
pub static SHARE_LINK: LinkMeter = LinkMeter::new();

/// QUIC holds at most this many unacknowledged bytes. Twice the congestion
/// window keeps the link full; anything more is a queue of old pictures
/// sitting on the sharer.
pub fn send_window_for(cwnd: u64) -> u64 {
    cwnd.saturating_mul(2).clamp(MIN_SEND_WINDOW, MAX_SEND_WINDOW)
}

/// Counters QUIC keeps for the whole connection, read once per window.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Wire {
    pub udp_bytes: u64,
    pub sent_packets: u64,
    pub lost_packets: u64,
}

#[derive(Default)]
pub struct Sampler {
    last: Option<Wire>,
    waited: Duration,
    backed_up: u32,
    bits: u64,
    span: Duration,
}

impl Sampler {
    /// The bridge waited this long for QUIC to accept bytes.
    pub fn waited(&mut self, wait: Duration) {
        self.waited += wait;
    }

    /// Closes a window of `elapsed`. Returns what the link carried when the
    /// bridge has been backed up for long enough to trust that number.
    pub fn close(&mut self, elapsed: Duration, wire: Wire) -> Option<u64> {
        let waited = std::mem::take(&mut self.waited);
        let Some(last) = self.last.replace(wire) else {
            return None;
        };
        if elapsed.is_zero() {
            return None;
        }
        let backed_up = waited.as_secs_f64() >= elapsed.as_secs_f64() * BACKED_UP_SHARE;
        if !backed_up {
            self.backed_up = 0;
            self.bits = 0;
            self.span = Duration::ZERO;
            return None;
        }
        let bytes = wire.udp_bytes.saturating_sub(last.udp_bytes);
        let sent = wire.sent_packets.saturating_sub(last.sent_packets);
        let lost = wire.lost_packets.saturating_sub(last.lost_packets).min(sent);
        // Resent packets are on the wire too, but they do not move the picture.
        let useful = if sent == 0 {
            bytes
        } else {
            bytes.saturating_mul(sent - lost) / sent
        };
        self.backed_up += 1;
        self.bits = self.bits.saturating_add(useful.saturating_mul(8));
        self.span += elapsed;
        if self.backed_up < BACKED_UP_WINDOWS {
            return None;
        }
        let bps = (self.bits as f64 / self.span.as_secs_f64()) as u64;
        self.backed_up = 0;
        self.bits = 0;
        self.span = Duration::ZERO;
        Some(bps)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const W: Duration = Duration::from_millis(250);

    fn wire(udp_bytes: u64, sent_packets: u64, lost_packets: u64) -> Wire {
        Wire { udp_bytes, sent_packets, lost_packets }
    }

    #[test]
    fn a_clear_link_reports_nothing() {
        let mut sampler = Sampler::default();
        assert_eq!(sampler.close(W, wire(0, 0, 0)), None);
        for step in 1..10u64 {
            sampler.waited(Duration::from_millis(5));
            assert_eq!(sampler.close(W, wire(step * 100_000, step * 80, 0)), None);
        }
    }

    #[test]
    fn one_backed_up_window_is_a_burst_not_a_slow_link() {
        let mut sampler = Sampler::default();
        sampler.close(W, wire(0, 0, 0));
        sampler.waited(Duration::from_millis(200));
        assert_eq!(sampler.close(W, wire(100_000, 80, 0)), None);
        assert_eq!(sampler.close(W, wire(200_000, 160, 0)), None);
        sampler.waited(Duration::from_millis(200));
        assert_eq!(sampler.close(W, wire(300_000, 240, 0)), None);
    }

    #[test]
    fn a_lasting_backup_reports_what_reached_the_wire_without_resends() {
        let mut sampler = Sampler::default();
        sampler.close(W, wire(0, 0, 0));
        sampler.waited(Duration::from_millis(150));
        assert_eq!(sampler.close(W, wire(125_000, 100, 0)), None);
        sampler.waited(Duration::from_millis(150));
        // 250 KB over half a second is 4 Mbps; a tenth of it was resent.
        let bps = sampler.close(W, wire(250_000, 200, 10)).unwrap();
        assert_eq!(bps, 3_800_000);
    }

    #[test]
    fn the_meter_keeps_the_lowest_report_until_read() {
        let meter = LinkMeter::new();
        assert_eq!(meter.take(), None);
        meter.report(6_000_000);
        meter.report(4_000_000);
        meter.report(5_000_000);
        assert_eq!(meter.take(), Some(4_000_000));
        assert_eq!(meter.take(), None);
    }

    #[test]
    fn the_send_window_follows_the_congestion_window() {
        assert_eq!(send_window_for(10_000), 128 * 1024);
        assert_eq!(send_window_for(200_000), 400_000);
        assert_eq!(send_window_for(10_000_000), 1024 * 1024);
    }
}
