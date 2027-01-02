//! A picture as it looks through frosted glass. Worked out once when the picture is decoded, so
//! glass over a picture costs the GPU no more to draw than the picture alone.

/// The frosted copy's longest side. Nothing finer is left after the blur.
const SIDE: usize = 256;
/// Three box passes of this radius come close to a Gaussian about 1% of the picture wide.
const RADIUS: usize = 2;
const PASSES: usize = 3;
/// A blur greys colors by mixing them, so glass gives some back, as the system's own does.
const SATURATION: f32 = 1.3;

/// `rgba` shrunk and blurred, with its size. It is drawn stretched over the original's place.
pub fn frost(w: u32, h: u32, rgba: &[u8]) -> (u32, u32, Vec<u8>) {
    let (w, h) = (w as usize, h as usize);
    let (tw, th, mut px) = shrink(w, h, rgba);
    let mut out = px.clone();
    for _ in 0..PASSES {
        blur(&px, &mut out, th, tw, 1, tw);
        blur(&out, &mut px, tw, th, tw, 1);
    }
    let bytes = px.iter().flat_map(|&[r, g, b, a]| {
        let grey = 0.2126 * r + 0.7152 * g + 0.0722 * b;
        let lift = |v: f32| (grey + (v - grey) * SATURATION).round().clamp(0.0, 255.0) as u8;
        [lift(r), lift(g), lift(b), a.round() as u8]
    });
    (tw as u32, th as u32, bytes.collect())
}

/// Averages blocks of pixels down to at most `SIDE` on the longest side.
fn shrink(w: usize, h: usize, rgba: &[u8]) -> (usize, usize, Vec<[f32; 4]>) {
    let long = w.max(h);
    let fit = |v: usize| if long > SIDE { (v * SIDE / long).max(1) } else { v };
    let (tw, th) = (fit(w), fit(h));
    let mut out = Vec::with_capacity(tw * th);
    for y in 0..th {
        let rows = y * h / th..(y + 1) * h / th;
        for x in 0..tw {
            let cols = x * w / tw..(x + 1) * w / tw;
            let count = (rows.len() * cols.len()) as f32;
            let mut sum = [0u32; 4];
            for row in rows.clone() {
                for p in rgba[(row * w + cols.start) * 4..(row * w + cols.end) * 4].chunks_exact(4) {
                    for (total, v) in sum.iter_mut().zip(p) {
                        *total += u32::from(*v);
                    }
                }
            }
            out.push(sum.map(|v| v as f32 / count));
        }
    }
    (tw, th, out)
}

/// One box pass over `lines` lines of `len` pixels, `step` apart within a line and `next` between
/// lines. Past an edge the edge pixel repeats, so the sides do not darken.
fn blur(from: &[[f32; 4]], to: &mut [[f32; 4]], lines: usize, len: usize, step: usize, next: usize) {
    let width = (2 * RADIUS + 1) as f32;
    for line in 0..lines {
        for i in 0..len {
            let mut sum = [0.0; 4];
            for k in 0..=2 * RADIUS {
                let at = (i + k).saturating_sub(RADIUS).min(len - 1);
                for (total, v) in sum.iter_mut().zip(from[line * next + at * step]) {
                    *total += v;
                }
            }
            to[line * next + i * step] = sum.map(|v| v / width);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_frosted_picture_keeps_its_shape_and_its_plain_colors() {
        let (w, h, out) = frost(1024, 512, &[200, 200, 200, 255].repeat(1024 * 512));
        assert_eq!((w, h), (256, 128));
        assert!(out.chunks_exact(4).all(|p| p == [200, 200, 200, 255]));
    }

    #[test]
    fn a_hard_edge_becomes_a_soft_one() {
        let row: Vec<u8> = (0..512).flat_map(|x| if x < 256 { [0, 0, 0, 255] } else { [255; 4] }).collect();
        let (w, _, out) = frost(512, 256, &row.repeat(256));
        let line: Vec<u8> = out.chunks_exact(4).take(w as usize).map(|p| p[0]).collect();
        assert_eq!((line[0], line[255]), (0, 255));
        assert!(line.windows(2).all(|p| p[0] <= p[1] && p[1] - p[0] < 50));
    }

    #[test]
    fn a_picture_of_any_size_is_frosted() {
        for (w, h) in [(1, 1), (3, 900), (5000, 2), (257, 255)] {
            let (fw, fh, out) = frost(w, h, &vec![90; (w * h * 4) as usize]);
            assert_eq!(out.len(), (fw * fh * 4) as usize);
        }
    }
}
