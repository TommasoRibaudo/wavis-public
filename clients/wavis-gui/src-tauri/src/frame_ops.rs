//! Hot-path frame helpers shared by the app and its Linux helper binaries
//! (`pw_capture_helper` and `native_share_viewer` include this file by path).
//!
//! Everything here runs once per video frame at up to 60 fps on 4K input, so
//! the pixel work is integer-only and split across threads.

use std::time::{Duration, Instant};

/// Paces a frame stream down to a maximum rate.
///
/// Emission times follow a fixed schedule instead of "time since the last
/// frame", and a frame may be up to a quarter interval early. Without that, a
/// 60 Hz source limited to 60 (or 30) fps loses every frame that arrives a
/// fraction of a millisecond early, which shows up as judder.
#[derive(Default)]
pub struct FramePacer {
    /// Scheduled (not actual) time of the last emitted frame.
    last: Option<Instant>,
}

impl FramePacer {
    /// Returns `true` if a frame arriving at `now` should be emitted.
    pub fn should_emit(&mut self, now: Instant, interval: Duration) -> bool {
        let Some(last) = self.last else {
            self.last = Some(now);
            return true;
        };
        let due = last + interval;
        if now + interval / 4 < due {
            return false;
        }
        // Stay on the schedule, but restart it after a gap so that a pause is
        // not followed by a burst.
        self.last = Some(if now > due + interval { now } else { due });
        true
    }
}

/// Largest size with the aspect ratio of `width`x`height` that fits the
/// maximum. Never upscales.
#[cfg(target_os = "linux")]
pub fn fit_within(width: usize, height: usize, max_w: usize, max_h: usize) -> (usize, usize) {
    if width <= max_w && height <= max_h {
        return (width, height);
    }
    let scale = (max_w as f64 / width as f64).min(max_h as f64 / height as f64);
    (
        ((width as f64 * scale) as usize).max(1),
        ((height as f64 * scale) as usize).max(1),
    )
}

/// Source index and 8-bit blend weight for each destination index.
#[cfg(target_os = "linux")]
fn sample_positions(src: usize, dst: usize) -> Vec<(usize, u32)> {
    (0..dst)
        .map(|i| {
            let pos = ((2 * i + 1) * src * 128 / dst).saturating_sub(128);
            let index = (pos >> 8).min(src - 1);
            let weight = if index + 1 < src { pos & 255 } else { 0 };
            (index, weight as u32)
        })
        .collect()
}

/// Blend two packed 8-bit x4 pixels (the fourth channel is discarded).
#[cfg(target_os = "linux")]
#[inline(always)]
fn lerp(a: u32, b: u32, t: u32) -> u32 {
    let rb = (((a & 0x00ff_00ff) * (256 - t) + (b & 0x00ff_00ff) * t) >> 8) & 0x00ff_00ff;
    let g = (((a >> 8) & 0xff) * (256 - t) + ((b >> 8) & 0xff) * t) & 0xff00;
    rb | g
}

/// Convert a 4-byte-per-pixel image to a tightly packed opaque one of size
/// `dst_w`x`dst_h` (bilinear), swapping the first and third channels if
/// `swap_rb`. Returns `None` if a dimension is zero or `src` is too short.
#[cfg(target_os = "linux")]
pub fn convert_scale(
    src: &[u8],
    (src_w, src_h): (usize, usize),
    stride: usize,
    (dst_w, dst_h): (usize, usize),
    swap_rb: bool,
) -> Option<Vec<u8>> {
    if src_w == 0 || src_h == 0 || dst_w == 0 || dst_h == 0 || stride < src_w * 4 {
        return None;
    }
    if src.len() < (src_h - 1) * stride + src_w * 4 {
        return None;
    }

    let finish = move |v: u32| {
        let v = if swap_rb {
            (v & 0xff00) | ((v & 0xff) << 16) | ((v >> 16) & 0xff)
        } else {
            v
        };
        (v | 0xff00_0000).to_le_bytes()
    };
    let same_size = (src_w, src_h) == (dst_w, dst_h);
    let columns = &sample_positions(src_w, dst_w);
    let rows = &sample_positions(src_h, dst_h);

    // Half the cores, at most six: the encoder and compositor need the rest.
    let threads = std::thread::available_parallelism()
        .map_or(1, |n| n.get() / 2)
        .clamp(1, 6);
    let band = dst_h.div_ceil(threads);
    let mut out = vec![0u8; dst_w * dst_h * 4];

    std::thread::scope(|scope| {
        for (chunk, band_rows) in out.chunks_mut(band * dst_w * 4).zip(rows.chunks(band)) {
            scope.spawn(move || {
                let pixel = |row: &[u8], x: usize| {
                    let i = x * 4;
                    u32::from_le_bytes([row[i], row[i + 1], row[i + 2], row[i + 3]])
                };
                for (dst, &(y, fy)) in chunk.chunks_exact_mut(dst_w * 4).zip(band_rows) {
                    let top = &src[y * stride..][..src_w * 4];
                    if same_size {
                        for (d, s) in dst.chunks_exact_mut(4).zip(top.chunks_exact(4)) {
                            d.copy_from_slice(&finish(u32::from_le_bytes([
                                s[0], s[1], s[2], s[3],
                            ])));
                        }
                        continue;
                    }
                    let bottom = &src[(y + 1).min(src_h - 1) * stride..][..src_w * 4];
                    for (d, &(x, fx)) in dst.chunks_exact_mut(4).zip(columns) {
                        let next = (x + 1).min(src_w - 1);
                        let a = lerp(pixel(top, x), pixel(top, next), fx);
                        let b = lerp(pixel(bottom, x), pixel(bottom, next), fx);
                        d.copy_from_slice(&finish(lerp(a, b, fy)));
                    }
                }
            });
        }
    });
    Some(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Count emitted frames for arrivals `period_us` apart with +/-2 ms jitter.
    fn emitted(period_us: u64, fps: u64, frames: u64) -> usize {
        let start = Instant::now();
        let mut pacer = FramePacer::default();
        (0..frames)
            .filter(|i| {
                let jitter = [0u64, 4000, 1000, 3000][(*i % 4) as usize];
                let at = start + Duration::from_micros(i * period_us + jitter);
                pacer.should_emit(at, Duration::from_nanos(1_000_000_000 / fps))
            })
            .count()
    }

    #[test]
    fn pacer_keeps_jittered_60hz_at_60_and_halves_it_at_30() {
        assert!(emitted(16_667, 60, 600) >= 595);
        let halved = emitted(16_667, 30, 600);
        assert!((295..=305).contains(&halved), "{halved}");
    }

    #[test]
    fn pacer_caps_a_faster_source() {
        let n = emitted(6_944, 60, 1440); // 144 Hz for 10 s
        assert!((590..=610).contains(&n), "{n}");
    }

    #[test]
    fn pacer_does_not_burst_after_a_gap() {
        let start = Instant::now();
        let step = Duration::from_millis(33);
        let mut pacer = FramePacer::default();
        assert!(pacer.should_emit(start, step));
        let later = start + Duration::from_secs(5);
        assert!(pacer.should_emit(later, step));
        assert!(!pacer.should_emit(later + Duration::from_millis(1), step));
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn fit_within_keeps_aspect_and_never_upscales() {
        assert_eq!(fit_within(3840, 2160, 2560, 1440), (2560, 1440));
        assert_eq!(fit_within(1280, 720, 2560, 1440), (1280, 720));
        assert_eq!(fit_within(100_000, 1, 2560, 1440), (2560, 1));
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn convert_swaps_channels_and_honours_stride() {
        // 2x2 BGRx with 4 bytes of row padding.
        let src = [
            1, 2, 3, 0, 4, 5, 6, 0, 99, 99, 99, 99, 7, 8, 9, 0, 10, 11, 12, 0,
        ];
        let out = convert_scale(&src, (2, 2), 12, (2, 2), true).unwrap();
        assert_eq!(
            out,
            [3, 2, 1, 255, 6, 5, 4, 255, 9, 8, 7, 255, 12, 11, 10, 255]
        );
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn scaling_preserves_solid_colour_and_averages_pairs() {
        let solid: Vec<u8> = [10u8, 20, 30, 0].repeat(64 * 48);
        for dst in [(32, 24), (17, 31), (100, 90), (1, 1)] {
            let out = convert_scale(&solid, (64, 48), 256, dst, false).unwrap();
            assert_eq!(out, [10u8, 20, 30, 255].repeat(dst.0 * dst.1));
        }
        let pair = [0, 0, 0, 0, 200, 100, 50, 0];
        let out = convert_scale(&pair, (2, 1), 8, (1, 1), false).unwrap();
        assert_eq!(out, [100, 50, 25, 255]);
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn convert_rejects_short_or_empty_input() {
        assert!(convert_scale(&[0; 15], (2, 2), 8, (2, 2), true).is_none());
        assert!(convert_scale(&[], (0, 0), 0, (1, 1), true).is_none());
    }
}
