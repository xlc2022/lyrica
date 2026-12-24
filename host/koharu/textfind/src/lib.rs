//! PaddleOCR's PP-OCRv5 server text detector (Apache-2.0), run by ONNX
//! Runtime on the CPU: the lines of text in a sign, a document or a photo, as
//! a layout Koharu's detection stage places like its own. Koharu's comic
//! layout model misses that text; this finds each line, tight.
//!
//! Pre- and post-processing follow the model's `inference.yml` (DBNet) and
//! PaddleOCR's DBPostProcess: the long side resized to 960 in steps of 32,
//! BGR normalised with ImageNet's mean and deviation; the probability map
//! thresholded at 0.3, each region kept at a mean score of 0.6 as its
//! smallest turned rectangle, grown by an unclip ratio of 1.5 of that
//! rectangle's area over its perimeter. An upright box around a line tilted
//! 20° came out two to three times its height. PaddleOCR's OCR pipeline
//! runs the detector at the picture's own size up to 4000 pixels; on the
//! CPU a 12-megapixel photo took about 55 s and 9.7 GB that way, and a
//! sign's lines came out the same at 960.
//! https://huggingface.co/PaddlePaddle/PP-OCRv5_server_det_onnx/blob/dcf248c4dcc064c6d030db241255f9e8fbc6733a/inference.yml

use std::sync::{Mutex, OnceLock};

use anyhow::{Context, Result, ensure};
use image::{GrayImage, ImageBuffer, Luma, RgbImage, imageops::FilterType};
use imageproc::{
    distance_transform::Norm,
    geometry::min_area_rect,
    point::Point,
    morphology::dilate,
    region_labelling::{Connectivity, connected_components},
};
use koharu_ml::koharu_layout_highres::{Kind, Layout, Lettering, Mask};
use koharu_runtime::Repository;
use ort::{environment::Environment, session::Session, value::Tensor};

const REPOSITORY: Repository = Repository::model(
    "PaddlePaddle/PP-OCRv5_server_det_onnx",
    "dcf248c4dcc064c6d030db241255f9e8fbc6733a",
);

/// ONNX Runtime's library, from the pinned wheel: where the image keeps it,
/// or `KOHARU_ONNXRUNTIME` for a build outside it.
fn library() -> std::path::PathBuf {
    std::env::var_os("KOHARU_ONNXRUNTIME").map_or_else(
        || "/opt/koharu/onnxruntime/libonnxruntime.so.1.32.0".into(),
        Into::into,
    )
}

const LONG: u32 = 960;
const MEAN: [f32; 3] = [0.485, 0.456, 0.406];
const STD: [f32; 3] = [0.229, 0.224, 0.225];
const THRESH: f32 = 0.3;
const BOX_THRESH: f32 = 0.6;
const UNCLIP: f32 = 1.5;
const MIN_SIDE: f32 = 3.0;

/// The detector, loaded: one session, run one picture at a time.
pub struct TextFinder {
    session: Mutex<Session>,
}

impl std::fmt::Debug for TextFinder {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("TextFinder")
    }
}

impl TextFinder {
    pub async fn load() -> Result<Self> {
        // ONNX Runtime is loaded once, from the image's own library, with its
        // telemetry off (the operator's rule; it only sends any on Windows,
        // and the container has no network).
        static RUNTIME: OnceLock<std::result::Result<Environment, String>> = OnceLock::new();
        let environment = RUNTIME
            .get_or_init(|| {
                ort::init_from(library())
                    .map_err(|error| error.to_string())?
                    .with_name("koharu-textfind")
                    .with_telemetry(false)
                    .build()
                    .map_err(|error| error.to_string())
            })
            .as_ref()
            .map_err(|error| anyhow::anyhow!("ONNX Runtime didn't load: {error}"))?;
        let [model] = REPOSITORY
            .resolve(["inference.onnx"])
            .await
            .context("failed to resolve the text detector's files")?;
        let session = Session::builder(environment)
            .and_then(|builder| builder.with_intra_threads(4).map_err(ort::Error::from))
            .and_then(|mut builder| builder.commit_from_file(model))
            .map_err(|error| anyhow::anyhow!("the text detector didn't load: {error}"))?;
        Ok(Self {
            session: Mutex::new(session),
        })
    }

    /// The picture's lines of text in reading order, each a block of text
    /// whose mask is its glyphs, with what Koharu's own measure misreads on
    /// a photo (`Line`).
    pub fn layout(&self, page: &RgbImage) -> Result<(Layout, Vec<Line>)> {
        let (width, height) = page.dimensions();
        ensure!(width > 0 && height > 0, "an empty picture");
        let scale = LONG as f32 / width.max(height) as f32;
        let side = |x: u32| (((x as f32 * scale) / 32.0).round() as u32).max(1) * 32;
        let (w, h) = (side(width), side(height));
        let resized = image::imageops::resize(page, w, h, FilterType::Triangle);
        let mut input = vec![0f32; (3 * w * h) as usize];
        let plane = (w * h) as usize;
        for (x, y, pixel) in resized.enumerate_pixels() {
            let at = (y * w + x) as usize;
            // BGR, as Paddle decodes.
            for (channel, value) in [pixel[2], pixel[1], pixel[0]].into_iter().enumerate() {
                input[channel * plane + at] = (value as f32 / 255.0 - MEAN[channel]) / STD[channel];
            }
        }
        let tensor = Tensor::from_array(([1usize, 3, h as usize, w as usize], input))?;
        let mut session = self
            .session
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let outputs = session.run(ort::inputs![tensor])?;
        let (shape, map) = outputs[0].try_extract_tensor::<f32>()?;
        ensure!(
            shape.len() == 4 && shape[2] as u32 == h && shape[3] as u32 == w,
            "the text detector answered a {shape:?} map for a {w}×{h} input"
        );
        let (labels, found) = regions(map, w, h);
        let back = (width as f32 / w as f32, height as f32 / h as f32);
        let mut lettering: Vec<(Lettering, Line)> = found
            .into_iter()
            .filter_map(|region| {
                let [x0, y0, x1, y1] = region.grown;
                let [x0, x1] = [x0 * back.0, x1 * back.0].map(|x| x.clamp(0.0, width as f32));
                let [y0, y1] = [y0 * back.1, y1 * back.1].map(|y| y.clamp(0.0, height as f32));
                let (left, top) = (x0.floor() as u32, y0.floor() as u32);
                let (right, bottom) = (x1.ceil() as u32, y1.ceil() as u32);
                if right <= left || bottom <= top {
                    return None;
                }
                let (grown, text, core) = (
                    region_of(&labels, &region, 1.0),
                    region_of(&labels, &region, TEXT),
                    region_of(&labels, &region, 0.0),
                );
                let on_map = |x: u32, y: u32| {
                    (
                        ((x as f32 + 0.5) / back.0) as u32,
                        ((y as f32 + 0.5) / back.1) as u32,
                    )
                };
                let inside = |x: u32, y: u32| {
                    let (mx, my) = on_map(x, y);
                    grown(mx, my)
                };
                let central = |x: u32, y: u32| {
                    let (mx, my) = on_map(x, y);
                    core(mx, my)
                };
                let lettered = |x: u32, y: u32| {
                    let (mx, my) = on_map(x, y);
                    text(mx, my)
                };
                // Another line's own pixels on the map.
                let theirs = |x: u32, y: u32| {
                    let (mx, my) = on_map(x, y);
                    let label = labels.get_pixel(mx.min(w - 1), my.min(h - 1))[0];
                    label != 0 && label != region.label
                };
                let bevel = (RIM * region.distance * back.0.max(back.1)).round().min(255.0) as u8;
                let (mask, ink) = glyphs(
                    page,
                    [left, top, right - left, bottom - top],
                    bevel,
                    inside,
                    lettered,
                    central,
                    theirs,
                );
                Some((
                    Lettering {
                        kind: Kind::Text,
                        score: region.score,
                        bbox: [x0, y0, x1, y1],
                        mask,
                        bubble: None,
                        panel: None,
                        room: None,
                    },
                    Line { tilt: region.tilt, ink },
                ))
            })
            .collect();
        reading_order(&mut lettering);
        let (lettering, lines) = lettering.into_iter().unzip();
        Ok((
            Layout {
                width,
                height,
                lettering,
                bubbles: Vec::new(),
                panels: Vec::new(),
            },
            lines,
        ))
    }
}

/// The glyphs of a line, as a mask over its box, within the line's own
/// region (its part of the map, grown as its box is, so a tilted line's box
/// takes none of its neighbours'): one Otsu split of the region's core, the
/// map's own pixels, which hold the glyphs and the ground right around them
/// (a line beside a panel's edge has a second ground in its grown region),
/// the ink the side that reaches the grown region's edge less, light
/// lettering on dark counting too, in parts that reach the core. The whole region
/// when the split finds no ink. Detection grows the mask past the glyphs as
/// it does a comic's, so the clean-up covers their edges but not the art
/// around them.
fn glyphs(
    page: &RgbImage,
    [x, y, width, height]: [u32; 4],
    bevel: u8,
    inside: impl Fn(u32, u32) -> bool,
    text: impl Fn(u32, u32) -> bool,
    core: impl Fn(u32, u32) -> bool,
    theirs: impl Fn(u32, u32) -> bool,
) -> (Mask, Option<[u8; 3]>) {
    let gray = image::imageops::grayscale(
        &image::imageops::crop_imm(page, x, y, width, height).to_image(),
    );
    let at = |px: u32, py: u32| (py * width + px) as usize;
    // Each asked for many times a pixel below, so worked out once.
    let region: Vec<bool> = gray.enumerate_pixels().map(|(px, py, _)| inside(x + px, y + py)).collect();
    let within = |px: u32, py: u32| region[at(px, py)];
    let mut histogram = [0u32; 256];
    for (px, py, pixel) in gray.enumerate_pixels() {
        if core(x + px, y + py) {
            histogram[pixel[0] as usize] += 1;
        }
    }
    let level = otsu(&histogram);
    // The region's edge: its pixels beside one outside it, or the box's.
    let edge: Vec<bool> = gray
        .enumerate_pixels()
        .map(|(px, py, _)| {
            within(px, py)
                && (px == 0
                    || py == 0
                    || px + 1 == width
                    || py + 1 == height
                    || !within(px - 1, py)
                    || !within(px + 1, py)
                    || !within(px, py - 1)
                    || !within(px, py + 1))
        })
        .collect();
    let on_rim = |px: u32, py: u32| edge[at(px, py)];
    let mut rim = [0u32; 256];
    for (px, py, pixel) in gray.enumerate_pixels() {
        if on_rim(px, py) {
            rim[pixel[0] as usize] += 1;
        }
    }
    // The ground is the side of the split that reaches the region's edge:
    // of each side's pixels in the region, the share in parts that touch
    // its rim, the ground's around every glyph, the glyphs' only where a
    // neighbour is cut. Light ink when the dark side's share is the larger.
    // The rim's majority alone read a tilted sign's white lettering, whose
    // rim reached the sky, and a lit panel's grey lettering, whose rim
    // reached its black frame, the wrong way round.
    let reaching = |dark_side: bool| {
        let side = GrayImage::from_fn(width, height, |px, py| {
            Luma([u8::from(within(px, py) && (gray.get_pixel(px, py)[0] <= level) == dark_side)])
        });
        let parts = connected_components(&side, Connectivity::Eight, Luma([0u8]));
        let count = parts.pixels().map(|part| part[0]).max().unwrap_or(0) as usize + 1;
        let mut touches = vec![false; count];
        for (px, py, part) in parts.enumerate_pixels() {
            if part[0] != 0 && on_rim(px, py) {
                touches[part[0] as usize] = true;
            }
        }
        let (all, reach) = parts.pixels().filter(|part| part[0] != 0).fold((0u64, 0u64), |(all, reach), part| {
            (all + 1, reach + u64::from(touches[part[0] as usize]))
        });
        reach as f64 / all.max(1) as f64
    };
    // Where the two shares are close, as in a small line whose every part
    // touches its rim, the rim's majority is the ground.
    let (dark_reach, light_reach) = (reaching(true), reaching(false));
    let light_ink = if (dark_reach - light_reach).abs() >= CLEAR {
        dark_reach > light_reach
    } else {
        let (edge, dark_edge) = (rim.iter().sum::<u32>(), rim[..=level as usize].iter().sum::<u32>());
        2 * dark_edge > edge
    };
    let level = deepen(&histogram, &rim, level, light_ink);
    let dark = |pixel: &Luma<u8>| pixel[0] <= level;
    let mut pixels: Vec<u8> = gray
        .enumerate_pixels()
        .map(|(px, py, pixel)| {
            if within(px, py) && dark(pixel) != light_ink {
                255
            } else {
                0
            }
        })
        .collect();
    // Ink is the parts that reach the core, and the parts the region holds
    // whole that reach the line's own text and no other line's: a glyph's
    // stroke apart from the rest of it (the foot of 全 on a manual's title
    // was left on the page, on Lunasa). The rest is the ground's, a panel's
    // edge or a branch across the line, or a neighbouring line's.
    let ink = GrayImage::from_raw(width, height, pixels.clone()).expect("a byte a pixel");
    let parts = connected_components(&ink, Connectivity::Eight, Luma([0u8]));
    let count = parts.pixels().map(|part| part[0]).max().unwrap_or(0) as usize + 1;
    let (mut touches, mut near, mut cut) = (vec![false; count], vec![false; count], vec![false; count]);
    let mut foreign = vec![false; count];
    for (px, py, part) in parts.enumerate_pixels() {
        let part = part[0] as usize;
        if part == 0 {
            continue;
        }
        touches[part] |= core(x + px, y + py);
        near[part] |= text(x + px, y + py);
        cut[part] |= on_rim(px, py);
        foreign[part] |= theirs(x + px, y + py);
    }
    for (pixel, part) in pixels.iter_mut().zip(parts.pixels()) {
        let part = part[0] as usize;
        if !touches[part] && !(near[part] && !cut[part] && !foreign[part]) {
            *pixel = 0;
        }
    }
    // The glyphs' colour: the median, channel by channel, of the inkiest
    // half of the ink in the core, past the edges a glyph shares with the
    // ground.
    let mut inked: Vec<(u8, [u8; 3])> = pixels
        .iter()
        .enumerate()
        .filter(|&(at, &pixel)| pixel != 0 && core(x + at as u32 % width, y + at as u32 / width))
        .map(|(at, _)| {
            let (px, py) = (at as u32 % width, at as u32 / width);
            (gray.get_pixel(px, py)[0], page.get_pixel(x + px, y + py).0)
        })
        .collect();
    inked.sort_by_key(|&(level, _)| if light_ink { 255 - level } else { level });
    inked.truncate(inked.len().div_ceil(2));
    let ink = (!inked.is_empty()).then(|| {
        [0, 1, 2].map(|channel| {
            let mut values: Vec<u8> = inked.iter().map(|(_, color)| color[channel]).collect();
            values.sort_unstable();
            values[values.len() / 2]
        })
    });
    // The glyphs' rim: the bevel, shade and blur a photo's lettering
    // carries past its ink, within the line's region and off any other
    // line's.
    if bevel > 0 && pixels.iter().any(|&pixel| pixel != 0) {
        let ink = GrayImage::from_raw(width, height, pixels.clone()).expect("a byte a pixel");
        let grown = dilate(&ink, Norm::LInf, bevel);
        for (at, pixel) in pixels.iter_mut().enumerate() {
            let (px, py) = (at as u32 % width, at as u32 / width);
            if grown.get_pixel(px, py)[0] != 0 && within(px, py) && !theirs(x + px, y + py) {
                *pixel = 255;
            }
        }
    }
    if pixels.iter().all(|&pixel| pixel == 0) {
        for (at, pixel) in pixels.iter_mut().enumerate() {
            let at = at as u32;
            *pixel = if within(at % width, at / width) {
                255
            } else {
                0
            };
        }
    }
    (
        Mask {
            x,
            y,
            width,
            height,
            pixels,
        },
        ink,
    )
}

/// Of a line's unclip distance (about two fifths of its glyphs' height:
/// 21 pixels on a shop sign's 50 pixel glyphs, so a 6 pixel rim),
/// how far its mask reaches past the ink, before Koharu grows every mask a
/// fixed 3 pixels, a margin set for a scan's crisp comic lettering. A
/// photo's lettering carries a rim past its ink that grows with its size:
/// a shop sign's raised letters, 50 pixels high, have a bevel and shade
/// lying just past that 3 pixels, and cleaning each line alone left grey
/// letter shapes where they stood (on Lunasa). Within the line's region,
/// which the detector draws around the text and not the ground past it.
const RIM: f32 = 0.3;

/// How far apart the shares of the two sides reaching a line's rim must be
/// for the one reaching it more to be the ground: a tenth of the region.
const CLEAR: f64 = 0.1;

/// Of the core, how far apart a lighter ink's mean and the ground's must
/// be for it to count as ink too: well past a ground's own grain.
const GAP: f64 = 48.0;

/// Of the core, the least share a lighter ink takes to count, and of the
/// rim, the most: the ground lies on the rim, a line's glyphs don't.
const INK_SHARE: f64 = 0.02;
const RIM_SHARE: f64 = 0.1;

/// `level`, Otsu's split of the core's `histogram`, moved into the ground
/// while the ground splits again into a part that is ink too: a part well
/// apart from the rest, a share of the core, and seldom on the `rim`. A
/// line of black Latin and grey Chinese split once lost the Chinese to
/// the ground (a manual's 型号 line, on Lunasa). Ink is at and below the
/// level, or above it when `light_ink`.
fn deepen(histogram: &[u32; 256], rim: &[u32; 256], level: u8, light_ink: bool) -> u8 {
    // Inkiest first: dark ink's levels as they are, light ink's turned over.
    let at = |index: usize| if light_ink { 255 - index } else { index };
    let core: Vec<f64> = (0..256).map(|index| f64::from(histogram[at(index)])).collect();
    let edge: Vec<f64> = (0..256).map(|index| f64::from(rim[at(index)])).collect();
    let (total, edges) = (core.iter().sum::<f64>(), edge.iter().sum::<f64>());
    let mut ink = if light_ink { 254 - usize::from(level) } else { usize::from(level) };
    for _ in 0..2 {
        if ink >= 254 {
            break;
        }
        let mut ground = [0u32; 256];
        for index in ink + 1..256 {
            ground[index] = histogram[at(index)];
        }
        let split = usize::from(otsu(&ground)).max(ink + 1);
        let part = |range: std::ops::Range<usize>| {
            let count: f64 = core[range.clone()].iter().sum();
            let mean = range.clone().map(|index| index as f64 * core[index]).sum::<f64>() / count.max(1.0);
            (count, mean, edge[range].iter().sum::<f64>())
        };
        let (count, mean, on_rim) = part(ink + 1..split + 1);
        let (rest, rest_mean, _) = part(split + 1..256);
        if count < INK_SHARE * total || rest == 0.0 || rest_mean - mean < GAP || on_rim > RIM_SHARE * edges {
            break;
        }
        ink = split;
    }
    if light_ink { (254 - ink) as u8 } else { ink as u8 }
}

/// Otsu's threshold of a histogram: the level splitting it with the most
/// variance between its two sides.
fn otsu(histogram: &[u32; 256]) -> u8 {
    let total: f64 = histogram.iter().map(|&count| f64::from(count)).sum();
    let sum: f64 = histogram
        .iter()
        .enumerate()
        .map(|(level, &count)| level as f64 * f64::from(count))
        .sum();
    let (mut below, mut below_sum, mut best, mut level) = (0.0, 0.0, -1.0, 0u8);
    for (at, &count) in histogram.iter().enumerate() {
        below += f64::from(count);
        below_sum += at as f64 * f64::from(count);
        let above = total - below;
        if below == 0.0 || above == 0.0 {
            continue;
        }
        let between = below * above * (below_sum / below - (sum - below_sum) / above).powi(2);
        if between > best {
            (best, level) = (between, at as u8);
        }
    }
    level
}

/// A region DBNet found: its mean score, its smallest turned rectangle
/// grown by the unclip distance as a box upright around it, in the map's
/// pixels, its label on the map, that distance, and its lines' turn.
struct Region {
    score: f32,
    grown: [f32; 4],
    label: u32,
    distance: f32,
    tilt: f32,
}

/// What a line's block in Koharu's layout doesn't say, and its measure of a
/// photo's lines misreads: how far its lines turn clockwise, in degrees
/// within ±45° (from horizontal, or from vertical for a vertical line), as
/// the detector's turned box lies, and the colour of its glyphs, the median
/// of the inkiest half of them. Koharu's measure read a sign's lines tilted
/// 20° in perspective as level, and the thin grey glyphs of a notice on a
/// lit panel as the panel's colour.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Line {
    pub tilt: f32,
    pub ink: Option<[u8; 3]>,
}

/// Of its unclip distance, how far past a region's own pixels its line's
/// text reaches: DBNet's labels are the text shrunk by (1 − 0.4²) of its
/// area over its perimeter, and the unclip distance is 1.5 of that over the
/// smaller label's, so the text's edge lies a little past half of it.
const TEXT: f32 = 0.6;

/// Whether a pixel of the map is in `region`: its own pixels dilated by
/// `reach` of its unclip distance, within its grown box.
fn region_of(
    labels: &ImageBuffer<Luma<u32>, Vec<u32>>,
    region: &Region,
    reach: f32,
) -> impl Fn(u32, u32) -> bool {
    let (w, h) = labels.dimensions();
    let [x0, y0, x1, y1] = region.grown;
    let (left, top) = (x0.max(0.0) as u32, y0.max(0.0) as u32);
    let (right, bottom) = ((x1.ceil() as u32).min(w), (y1.ceil() as u32).min(h));
    let own = GrayImage::from_fn(right - left, bottom - top, |x, y| {
        Luma([if labels.get_pixel(left + x, top + y)[0] == region.label {
            255
        } else {
            0
        }])
    });
    let by = (reach * region.distance).ceil().min(255.0) as u8;
    let grown = match by {
        0 => own,
        by => dilate(&own, Norm::LInf, by),
    };
    move |x, y| {
        (left..right).contains(&x)
            && (top..bottom).contains(&y)
            && grown.get_pixel(x - left, y - top)[0] != 0
    }
}

/// DBNet's post-processing on the probability map: each region over the
/// threshold whose mean score passes, as a box grown by the unclip distance
/// (area × ratio ÷ perimeter), in the map's pixels.
fn regions(map: &[f32], w: u32, h: u32) -> (ImageBuffer<Luma<u32>, Vec<u32>>, Vec<Region>) {
    let bitmap = GrayImage::from_fn(w, h, |x, y| {
        Luma([u8::from(map[(y * w + x) as usize] > THRESH)])
    });
    let labels = connected_components(&bitmap, Connectivity::Eight, Luma([0u8]));
    // Each region's score sum, size, and the corners of its edge pixels,
    // which hold its smallest turned rectangle as all of it would.
    let mut found: Vec<Option<(f32, u32, Vec<Point<f32>>)>> = Vec::new();
    for (x, y, label) in labels.enumerate_pixels() {
        let label = label[0];
        if label == 0 {
            continue;
        }
        let at = label as usize - 1;
        if found.len() <= at {
            found.resize(at + 1, None);
        }
        let entry = found[at].get_or_insert_with(|| (0.0, 0, Vec::new()));
        entry.0 += map[(y * w + x) as usize];
        entry.1 += 1;
        let same = |x: i64, y: i64| {
            x >= 0 && y >= 0 && x < i64::from(w) && y < i64::from(h) && labels.get_pixel(x as u32, y as u32)[0] == label
        };
        let (sx, sy) = (i64::from(x), i64::from(y));
        if !(same(sx - 1, sy) && same(sx + 1, sy) && same(sx, sy - 1) && same(sx, sy + 1)) {
            let (fx, fy) = (x as f32, y as f32);
            entry.2.extend([
                Point::new(fx, fy),
                Point::new(fx + 1.0, fy),
                Point::new(fx, fy + 1.0),
                Point::new(fx + 1.0, fy + 1.0),
            ]);
        }
    }
    let found = found
        .into_iter()
        .enumerate()
        .filter_map(|(at, found)| found.map(|found| (at as u32 + 1, found)))
        .filter_map(|(label, (sum, count, edge))| {
            let score = sum / count as f32;
            let [p0, p1, p2, _] = min_area_rect(&edge);
            let (along, across) = ((p1.x - p0.x, p1.y - p0.y), (p2.x - p1.x, p2.y - p1.y));
            let (a, b) = (along.0.hypot(along.1), across.0.hypot(across.1));
            if score < BOX_THRESH || a.min(b) < MIN_SIDE {
                return None;
            }
            let distance = a * b * UNCLIP / (2.0 * (a + b));
            // The rectangle grown by the distance each side, and the box
            // upright around it.
            let centre = ((p0.x + p2.x) / 2.0, (p0.y + p2.y) / 2.0);
            let (u, v) = ((along.0 / a, along.1 / a), (across.0 / b, across.1 / b));
            let (half_a, half_b) = (a / 2.0 + distance, b / 2.0 + distance);
            let mut grown = [f32::MAX, f32::MAX, f32::MIN, f32::MIN];
            for (i, j) in [(-1.0, -1.0), (1.0, -1.0), (-1.0, 1.0), (1.0, 1.0)] {
                let x = centre.0 + i * half_a * u.0 + j * half_b * v.0;
                let y = centre.1 + i * half_a * u.1 + j * half_b * v.1;
                grown = [grown[0].min(x), grown[1].min(y), grown[2].max(x), grown[3].max(y)];
            }
            // Its lines run along its longer side.
            let long = if a >= b { along } else { across };
            let tilt = (long.1.atan2(long.0).to_degrees() + 45.0).rem_euclid(90.0) - 45.0;
            (2.0 * half_a.min(half_b) >= MIN_SIDE + 2.0).then_some(Region {
                score,
                grown,
                label,
                distance,
                tilt,
            })
        })
        .collect();
    (labels, found)
}

/// Top to bottom, then left to right among boxes whose tops are within 10
/// pixels, as PaddleOCR sorts its boxes.
fn reading_order(lettering: &mut [(Lettering, Line)]) {
    lettering.sort_by(|(a, _), (b, _)| {
        a.bbox[1]
            .total_cmp(&b.bbox[1])
            .then(a.bbox[0].total_cmp(&b.bbox[0]))
    });
    for i in 1..lettering.len() {
        let mut j = i;
        while j > 0
            && (lettering[j].0.bbox[1] - lettering[j - 1].0.bbox[1]).abs() < 10.0
            && lettering[j].0.bbox[0] < lettering[j - 1].0.bbox[0]
        {
            lettering.swap(j, j - 1);
            j -= 1;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn grey_glyphs_beside_black_ones_are_ink_but_a_grey_ground_is_not() {
        let levels = |parts: &[(usize, u32)]| {
            let mut histogram = [0u32; 256];
            for &(level, count) in parts {
                histogram[level] = count;
            }
            histogram
        };
        // Paper at 240, black Latin at 20, grey Chinese at 150, which one
        // split leaves with the paper; the rim all paper.
        let core = levels(&[(20, 400), (150, 150), (240, 1500)]);
        assert!(otsu(&core) < 150);
        let level = deepen(&core, &levels(&[(240, 400)]), otsu(&core), false);
        assert!((150..240).contains(&level), "{level}");
        // The same grey on the rim is ground: a photo's, not a glyph's.
        let ground = levels(&[(150, 200), (240, 200)]);
        assert_eq!(deepen(&core, &ground, otsu(&core), false), otsu(&core));
        // White letters on a dark sign, with a mid-grey second ink, turned over.
        let sign = levels(&[(235, 400), (110, 150), (20, 1500)]);
        assert!(otsu(&sign) >= 110);
        let level = deepen(&sign, &levels(&[(20, 400)]), otsu(&sign), true);
        assert!((20..110).contains(&level), "{level}");
    }

    #[test]
    fn a_stroke_apart_from_its_glyph_is_ink_but_a_neighbours_is_not() {
        // White paper; a glyph across the core (rows 8–15), its foot apart
        // under it (row 17), and a neighbouring line's glyph (rows 20–21),
        // both within this line's text reach: only the neighbour's map
        // pixels tell them apart.
        let page = RgbImage::from_fn(40, 32, |x, y| {
            let ink = ((5..35).contains(&x) && (8..16).contains(&y) && x % 4 == 0)
                || ((5..35).contains(&x) && y == 17)
                || ((5..35).contains(&x) && (20..22).contains(&y) && x % 3 == 0);
            image::Rgb(if ink { [40; 3] } else { [250; 3] })
        });
        let (mask, _) = glyphs(
            &page,
            [0, 0, 40, 32],
            0,
            |_, y| y < 30,
            |_, y| (6..24).contains(&y),
            |_, y| (10..14).contains(&y),
            |_, y| (20..22).contains(&y),
        );
        let ink = |x: u32, y: u32| mask.pixels[(y * 40 + x) as usize] != 0;
        assert!(ink(8, 10), "the glyph");
        assert!(ink(20, 17), "its foot");
        assert!(!ink(6, 20), "the neighbour's glyph");
    }

    #[test]
    fn a_glyphs_mask_takes_its_rim_but_not_past_its_region_or_into_a_neighbour() {
        // A dark glyph (columns 10–19, rows 10–19) with a pale bevel round
        // it on paper; the region ends at row 22; a neighbour's map pixels
        // from column 22.
        let page = RgbImage::from_fn(40, 32, |x, y| {
            let glyph = (10..20).contains(&x) && (10..20).contains(&y);
            let bevel = (8..22).contains(&x) && (8..22).contains(&y);
            image::Rgb(if glyph { [40; 3] } else if bevel { [215; 3] } else { [200; 3] })
        });
        let mask = |rim| {
            glyphs(&page, [0, 0, 40, 32], rim, |_, y| y < 22, |_, _| true, |x, y| (4..26).contains(&x) && (6..21).contains(&y), |x, _| x >= 22).0
        };
        let ink = |mask: &Mask, x: u32, y: u32| mask.pixels[(y * 40 + x) as usize] != 0;
        let bare = mask(0);
        assert!(ink(&bare, 12, 12) && !ink(&bare, 8, 8), "the ink alone");
        let rimmed = mask(3);
        assert!(ink(&rimmed, 7, 7) && ink(&rimmed, 8, 15), "the bevel and a pixel past it");
        assert!(!ink(&rimmed, 6, 6), "no further than the rim");
        assert!(!ink(&rimmed, 15, 22), "not past the region");
        assert!(!ink(&rimmed, 22, 15), "not into the neighbour");
    }

    #[test]
    fn a_line_on_the_map_is_one_box_grown_by_the_unclip_distance() {
        let (w, h) = (64, 32);
        let mut map = vec![0f32; (w * h) as usize];
        for y in 10..14 {
            for x in 8..48 {
                map[(y * w + x) as usize] = 0.9;
            }
        }
        // A faint speck is no text.
        map[(30 * w + 60) as usize] = 0.35;
        let (labels, found) = regions(&map, w, h);
        assert_eq!(found.len(), 1);
        let Region {
            score,
            grown: [x0, y0, x1, y1],
            ..
        } = found[0];
        let inside = region_of(&labels, &found[0], 1.0);
        assert!(inside(8, 10) && inside(47, 13) && !inside(60, 30));
        assert!((score - 0.9).abs() < 1e-5);
        let distance = 40.0 * 4.0 * UNCLIP / (2.0 * 44.0);
        assert!((x0 - (8.0 - distance)).abs() < 1e-4 && (y0 - (10.0 - distance)).abs() < 1e-4);
        assert!((x1 - (48.0 + distance)).abs() < 1e-4 && (y1 - (14.0 + distance)).abs() < 1e-4);
    }

    #[test]
    fn a_tilted_line_is_a_turned_box_grown_by_its_own_size() {
        // A line 60 long and 5 thick, turned 20° clockwise.
        let (w, h) = (96, 64);
        let mut map = vec![0f32; (w * h) as usize];
        let (sin, cos) = 20f32.to_radians().sin_cos();
        for y in 0..h {
            for x in 0..w {
                let (dx, dy) = (x as f32 - 48.0, y as f32 - 32.0);
                let (along, across) = (dx * cos + dy * sin, dy * cos - dx * sin);
                if along.abs() <= 30.0 && across.abs() <= 2.5 {
                    map[(y * w + x) as usize] = 0.9;
                }
            }
        }
        let (_, found) = regions(&map, w, h);
        assert_eq!(found.len(), 1);
        assert!((found[0].tilt - 20.0).abs() < 2.0, "{}", found[0].tilt);
        // Grown by its own rectangle's area over its perimeter, about 3,
        // not by its upright box's (60 × 25), about 9.
        assert!(found[0].distance < 5.0, "{}", found[0].distance);
    }
}
