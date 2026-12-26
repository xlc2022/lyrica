//! Headless Koharu: the model host's picture translator, without a translator.
//!
//! `POST /read?as=comic` takes a picture's bytes, finds and reads its text
//! with Koharu's detector and OCR; `POST /read?as=picture` (a sign, a
//! document, a photo) finds its lines with PP-OCRv5's detector and leaves
//! reading them to the caller. Either keeps the picture as a scan in memory
//! for `SCAN_LIFE`. `POST /letter` takes a scan and the caller's translation
//! of some of its lines, each with an optional size and fit, cleans those
//! lines away (LaMa for comics, Big-LaMa for pictures) and letters the
//! translations in, as Koharu places them, and answers the picture as a PNG
//! with each lettered line's size and fit in a header. `POST /drop` lets
//! go of the scans it names at once, for a client that forgets its work.
//!
//! Nothing is written to a disk: projects are in-memory SQLite, the root
//! file system is read-only, and nothing about a picture's text is logged
//! (only stage names, counts and timings).

use std::{
    collections::{BTreeMap, BTreeSet, HashMap},
    io::Cursor,
    net::SocketAddr,
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    time::{Duration, Instant},
};

use anyhow::{Context as _, Result};
use axum::{
    Json, Router,
    body::Bytes,
    extract::{DefaultBodyLimit, Query, State},
    http::{StatusCode, header},
    response::{IntoResponse, Response},
    routing::{get, post},
};
use image::{ImageDecoder as _, metadata::Orientation};
use koharu_pipeline::{Detector, Event, Inpainter, Outcome, Pipeline, PipelineConfig, Recognizer, Request, Stage, Target};
use koharu_renderer::{Renderer, RendererConfig};
use koharu_scene::{Direction, Edit, Frame, Hash, LayerId, Meta, Op, PageId, Project, Role, Session};
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use uuid::Uuid;

/// How long a scan is kept after its last use.
const SCAN_LIFE: Duration = Duration::from_secs(15 * 60);
/// How often scans past their life are looked for.
const SWEEP: Duration = Duration::from_secs(60);
/// The most scans kept at once; the least recently used goes first.
const SCANS: usize = 8;
/// The largest picture taken, in bytes (as host-api's own limit for images).
const MAX_BODY: usize = 64 << 20;
/// The longest translation of one line, in characters.
const MAX_LINE: usize = 2_000;
/// How long one run may take before the request fails.
const RUN_LIMIT: Duration = Duration::from_secs(600);
/// The sizes a line may be set at, in pixels.
const SIZES: std::ops::RangeInclusive<f64> = 4.0..=400.0;
/// The header `/letter` reports each lettered line's size and fit in.
const LETTERED: &str = "koharu-lettered";

/// What a picture is, which the caller says: a comic's page, read by
/// Koharu's own detector and OCR, or anything else with text in it (a sign,
/// a document, a photo), whose lines PP-OCRv5 finds and the caller reads.
#[derive(Clone, Copy, Debug, PartialEq, Deserialize)]
#[serde(rename_all = "lowercase")]
enum Route {
    Comic,
    Picture,
}

/// How a line's translation meets its room: shrunk to stay inside it, or at
/// its size, running past it.
#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
enum Fit {
    Shrink,
    None,
}

struct Scan {
    session: Arc<Mutex<Session>>,
    page: PageId,
    /// Each line's block, in reading order; line n is `lines[n - 1]`.
    lines: Vec<LayerId>,
    route: Route,
    used: Instant,
    /// Held by the letter at work on it: the next waits its turn.
    lettering: Arc<tokio::sync::Mutex<()>>,
}

impl Scan {
    fn expired(&self) -> bool {
        self.used.elapsed() >= SCAN_LIFE
    }
}

/// Whether the process is about to exit, so it takes no new work.
static EXITING: AtomicBool = AtomicBool::new(false);

struct App {
    pipeline: Pipeline,
    renderer: Renderer,
    scans: Mutex<HashMap<Uuid, Scan>>,
}

#[derive(Serialize)]
struct Line {
    /// Its number, from 1, in reading order.
    line: usize,
    /// Its box on the picture: x, y, width, height, in pixels.
    #[serde(rename = "box")]
    bounds: [i64; 4],
    vertical: bool,
    /// `text` or `sfx`.
    kind: &'static str,
    /// What the OCR read, for a comic; a picture's lines the caller reads.
    #[serde(skip_serializing_if = "Option::is_none")]
    text: Option<String>,
    /// The language the reader took it for, as a BCP 47 tag; a comic's only.
    #[serde(skip_serializing_if = "Option::is_none")]
    language: Option<String>,
    /// A picture's line as a PNG, base64: its box cut from the picture, for
    /// the caller to read.
    #[serde(skip_serializing_if = "Option::is_none")]
    crop: Option<String>,
}

#[derive(Serialize)]
struct Read {
    scan: Uuid,
    width: u32,
    height: u32,
    lines: Vec<Line>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ReadQuery {
    /// What the picture is: `comic` or `picture`.
    #[serde(rename = "as")]
    route: Route,
    /// A comic's OCR model: `hayai-ocr` (the default) or `manga-ocr-ar`.
    #[serde(default)]
    recognizer: Option<Recognizer>,
    /// Whether the font model reads each line's lettering style, which the
    /// letter then sets its translation in; off (the desktop app's default)
    /// letters every line in the antique face.
    #[serde(default)]
    style: bool,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct DropRequest {
    scans: Vec<Uuid>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct LetterRequest {
    scan: Uuid,
    lines: Vec<Lettered>,
    /// The translations' language, a BCP 47 tag; English when unset.
    #[serde(default)]
    language: Option<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Lettered {
    line: usize,
    to: String,
    /// The size to set it at, in pixels, in place of the page's.
    #[serde(default)]
    size: Option<f64>,
    /// How it meets its room, in place of placement's choice.
    #[serde(default)]
    fit: Option<Fit>,
}

/// What `/letter` reports of a line it lettered: the size it drew at, in
/// pixels, how it meets its room, and whether it runs past it.
#[derive(Serialize)]
struct Report {
    line: usize,
    size: f64,
    fit: Fit,
    overflows: bool,
    /// Drawn at under `SMALL` of the size it was set at, as a picture's
    /// line shrunk past Koharu's floor to fit its box (`fit_down`).
    small: bool,
    /// How many of its characters its face has no glyph for, which would
    /// draw as boxes: `/letter` refuses the line instead.
    #[serde(skip)]
    uncovered: usize,
}

/// Of a line's set size, the share it may shrink to before its report
/// says it is small: Koharu's own floor for shrinking.
const SMALL: f64 = 0.5;

/// A lettered picture's PNG and its lines' reports.
type Lettering = (Vec<u8>, Vec<Report>);

/// A failure the caller made (400) or one of ours (500), with a message that
/// never quotes the picture's text.
#[derive(Debug)]
struct Failure(StatusCode, String);

impl IntoResponse for Failure {
    fn into_response(self) -> Response {
        // The model host's error shape (host/API.md, errors): a code a caller can act on, and fixed words.
        let code = match self.0 {
            StatusCode::BAD_REQUEST | StatusCode::PAYLOAD_TOO_LARGE => "invalid",
            StatusCode::NOT_FOUND => "not_found",
            StatusCode::SERVICE_UNAVAILABLE => "model_unavailable",
            _ => "internal",
        };
        (self.0, Json(serde_json::json!({ "error": { "code": code, "message": self.1 } }))).into_response()
    }
}

fn bad(message: impl Into<String>) -> Failure {
    Failure(StatusCode::BAD_REQUEST, message.into())
}

fn ours(error: anyhow::Error) -> Failure {
    Failure(StatusCode::INTERNAL_SERVER_ERROR, format!("{error:#}"))
}

#[tokio::main]
async fn main() -> Result<()> {
    tracing_subscriber::fmt().with_env_filter(tracing_subscriber::EnvFilter::new("warn,koharu_headless=info")).init();
    let app = Arc::new(App { pipeline: Pipeline::new(app_config()), renderer: Renderer::new().passing(), scans: Mutex::new(HashMap::new()) });
    // A scan goes at the end of its life even if no other picture is read.
    let kept = Arc::clone(&app);
    tokio::spawn(async move {
        let mut sweep = tokio::time::interval(SWEEP);
        loop {
            sweep.tick().await;
            kept.scans.lock().retain(|_, scan| !scan.expired());
        }
    });
    let router = Router::new()
        .route("/health", get(health))
        .route("/read", post(read))
        .route("/letter", post(letter))
        .route("/drop", post(drop_scans))
        .route("/load", post(load))
        .route("/unload", post(unload))
        .route("/reset", post(unload))
        .layer(DefaultBodyLimit::max(MAX_BODY))
        .with_state(app);
    let port: u16 = std::env::var("KOHARU_PORT").ok().map_or(Ok(8090), |port| port.parse()).context("KOHARU_PORT is a port")?;
    let address = SocketAddr::from(([0, 0, 0, 0], port));
    let listener = tokio::net::TcpListener::bind(address).await?;
    tracing::info!(%address, "listening");
    axum::serve(listener, router).await?;
    Ok(())
}

/// Answers `ok`, or 503 once the process is about to exit, so the host waits
/// for the fresh one.
async fn health() -> Result<&'static str, Failure> {
    ensure_staying()?;
    Ok("ok")
}

async fn read(State(app): State<Arc<App>>, Query(query): Query<ReadQuery>, bytes: Bytes) -> Result<Json<Read>, Failure> {
    ensure_loaded()?;
    ensure_picture(&bytes)?;
    let started = Instant::now();
    let bytes = as_seen(bytes)?;
    let (session, page) = import(&bytes).map_err(ours)?;
    let session = Arc::new(Mutex::new(session));
    let mut config = app_config();
    config.detector.style = query.style;
    let stages = match query.route {
        Route::Comic => {
            if let Some(recognizer) = query.recognizer {
                config.recognizer.model = recognizer;
            }
            vec![Stage::Detect, Stage::Recognize]
        }
        Route::Picture => {
            if query.recognizer.is_some() {
                return Err(bad("a recognizer reads comics only; a picture's lines are read by the caller"));
            }
            config.detector.model = Detector::PpOcrV5;
            vec![Stage::Detect]
        }
    };
    run(&app, &session, Target::Project, stages, Some(config)).await?;
    let pixels = match query.route {
        Route::Picture => Some(koharu_renderer::image_reader(&bytes).ok().and_then(|reader| reader.decode().ok()).ok_or_else(|| bad("that isn't a picture Headless Koharu can read"))?.to_rgb8()),
        Route::Comic => None,
    };
    let (lines, ids, width, height) = {
        let held = session.lock();
        let project = held.project();
        let view = project.page(page).map_err(|error| ours(error.into()))?;
        let (width, height) = (view.size.width, view.size.height);
        let mut lines = Vec::new();
        let mut ids = Vec::new();
        for (id, block) in project.blocks(page).map_err(|error| ours(error.into()))? {
            let text = block.source.content.text();
            if query.route == Route::Comic && text.trim().is_empty() {
                continue;
            }
            let Some(bounds) = block.source.bounds() else {
                continue;
            };
            let bounds_px = [bounds.x0.round().max(0.0) as i64, bounds.y0.round().max(0.0) as i64, bounds.width().round().max(0.0) as i64, bounds.height().round().max(0.0) as i64];
            let crop = pixels.as_ref().map(|pixels| crop(pixels, bounds_px)).transpose().map_err(ours)?;
            ids.push(id);
            lines.push(Line {
                line: ids.len(),
                bounds: bounds_px,
                vertical: block.source.direction == Direction::Vertical,
                kind: match block.role {
                    Role::Sfx => "sfx",
                    Role::Text => "text",
                },
                text: (query.route == Route::Comic).then_some(text),
                language: (query.route == Route::Comic).then(|| block.source.language.to_string()),
                crop,
            });
        }
        (lines, ids, width, height)
    };
    let scan = Uuid::new_v4();
    keep(&app, scan, Scan { session, page, lines: ids, route: query.route, used: Instant::now(), lettering: Arc::default() });
    tracing::info!(lines = lines.len(), seconds = started.elapsed().as_secs_f32(), "read");
    Ok(Json(Read { scan, width, height, lines }))
}

/// Letters in a task of its own, which a caller that goes away doesn't cut
/// short: the pipeline writes to the scan to its end whoever waits, so the
/// task stays to put the scan back as it was (`letter_scan`).
async fn letter(State(app): State<Arc<App>>, Json(request): Json<LetterRequest>) -> Result<Response, Failure> {
    // Dropped with this call, when its caller goes away.
    let (_waiting, gone) = tokio::sync::oneshot::channel::<()>();
    tokio::spawn(letter_scan(app, request, gone)).await.map_err(|_| ours(anyhow::anyhow!("Headless Koharu's server failed while lettering (it panicked)")))?
}

/// One letter, whole or not at all: a call that fails, or whose caller has
/// `gone`, takes the scan back to where it stood, so the next one doesn't
/// draw this one's lines. One letter works on a scan at a time.
async fn letter_scan(app: Arc<App>, request: LetterRequest, mut gone: tokio::sync::oneshot::Receiver<()>) -> Result<Response, Failure> {
    ensure_loaded()?;
    let started = Instant::now();
    let (session, page, lines, route, lettering) = {
        let mut scans = app.scans.lock();
        // One past its life may still wait for the sweep.
        scans.retain(|_, scan| !scan.expired());
        let scan = scans.get_mut(&request.scan).ok_or_else(|| Failure(StatusCode::NOT_FOUND, "that scan is gone (scans last 15 minutes, and a host restart drops them); read the picture again".to_owned()))?;
        scan.used = Instant::now();
        (Arc::clone(&scan.session), scan.page, scan.lines.clone(), scan.route, Arc::clone(&scan.lettering))
    };
    ensure_lines(&request.lines, lines.len())?;
    let language = request.language.as_deref().unwrap_or("en");
    let mut config = app_config();
    if route == Route::Picture {
        // LaMa's manga weights smear photos; Big-LaMa's keep them.
        config.inpainter.model = Inpainter::BigLama;
    }
    config.translator.target = language.parse().map_err(|_| bad(format!("{language} isn't a language tag")))?;
    config.translator.texts = request.lines.iter().map(|each| (lines[each.line - 1], each.to.clone())).collect::<BTreeMap<_, _>>();
    let blocks: Vec<LayerId> = config.translator.texts.keys().copied().collect();
    let _turn = lettering.lock().await;
    // The caller went away while another letter was at work.
    let left = |gone: &mut tokio::sync::oneshot::Receiver<()>| matches!(gone.try_recv(), Err(tokio::sync::oneshot::error::TryRecvError::Closed));
    if left(&mut gone) {
        return Err(bad("the caller went away"));
    }
    // Where the scan stood before this call.
    let before = {
        let held = session.lock();
        (held.history().current, held.revision())
    };
    let (scan, count) = (request.scan, request.lines.len());
    let lettered = match run(&app, &session, Target::Blocks(blocks), [Stage::Inpaint, Stage::Translate], Some(config)).await {
        Ok(()) => draw(&app, &session, page, request.lines, lines, route).await,
        Err(failure) => Err(failure),
    };
    let (png, reports) = match lettered {
        Ok(lettered) if !left(&mut gone) => lettered,
        other => {
            let Failure(status, message) = other.err().unwrap_or_else(|| bad("the caller went away"));
            if go_back(&mut session.lock(), &before).unwrap_or(false) {
                return Err(Failure(status, message));
            }
            // Its history no longer reaches back to before this call: the
            // scan can't be trusted, so it goes, and the caller reads again.
            app.scans.lock().remove(&scan);
            return Err(Failure(status, format!("{message}; this reading is gone, so read the picture again first")));
        }
    };
    let overflowing = reports.iter().filter(|each| each.overflows).count();
    tracing::info!(lines = count, overflowing, seconds = started.elapsed().as_secs_f32(), "lettered");
    // Numbers and fixed words only, never the text.
    let reports = serde_json::to_string(&reports).map_err(|error| ours(error.into()))?;
    Ok(([(header::CONTENT_TYPE, "image/png".to_owned()), (header::HeaderName::from_static(LETTERED), reports)], png).into_response())
}

/// Sets the lines the pipeline wrote as `lettered` asks, and draws the page:
/// its PNG and each line's report, or the lines its font can't draw.
async fn draw(app: &Arc<App>, session: &Arc<Mutex<Session>>, page: PageId, lettered: Vec<Lettered>, lines: Vec<LayerId>, route: Route) -> Result<Lettering, Failure> {
    // Laying out and drawing may load a face (fonts/catalog.rs blocks on its
    // own runtime to read the file), which panics on one of this server's
    // async workers: it runs on a blocking thread, as the pipeline's stages
    // do. A panic there fails this call loudly rather than drop it.
    let (renderer, session) = (Arc::clone(app), Arc::clone(session));
    tokio::task::spawn_blocking(move || -> Result<Result<Lettering, Failure>> {
        let mut held = session.lock();
        let ops = overrides(&held.project(), route, &lettered, &lines)?;
        if !ops.is_empty() {
            held.apply(Edit { label: "Fit".to_owned(), ops })?;
        }
        // Each line's set size, before it shrinks past it.
        let set = {
            let project = held.project();
            lettered
                .iter()
                .map(|each| Ok(block(&project, lines[each.line - 1])?.translation.as_ref().and_then(|text| text.style.chars.size)))
                .collect::<Result<Vec<_>>>()?
        };
        if route == Route::Picture {
            into_free_space(&renderer.renderer, &mut held, page, &lettered, &lines)?;
            fit_down(&renderer.renderer, &mut held, &lettered, &lines)?;
        }
        let project = held.project();
        let reports = lettered
            .iter()
            .zip(set)
            .map(|(each, set)| {
                let mut drawn = report(&renderer.renderer, &project, each.line, lines[each.line - 1])?;
                drawn.small = set.is_some_and(|set| drawn.size < SMALL * set);
                Ok(drawn)
            })
            .collect::<Result<Vec<_>>>()?;
        if let Some(failure) = uncovered(&reports) {
            return Ok(Err(failure));
        }
        let frame = renderer.renderer.render(&held, page)?;
        let raster = frame.rasterize()?;
        let mut png = Vec::new();
        raster.image.write_to(&mut Cursor::new(&mut png), image::ImageFormat::Png)?;
        Ok(Ok((png, reports)))
    })
    .await
    .map_err(|_| ours(anyhow::anyhow!("Headless Koharu's server failed while lettering (it panicked)")))?
    .map_err(ours)?
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct LoadRequest {
    /// The CUDA GPU's index the host placed Headless Koharu on; `null` for the CPU.
    gpu: Option<usize>,
}

/// Puts Headless Koharu on the host's chosen device and loads its models there. A
/// process already on another device exits, and Docker starts it again for
/// the host's next try (as the speech server does).
async fn load(Json(request): Json<LoadRequest>) -> Result<StatusCode, Failure> {
    ensure_staying()?;
    if !koharu_runtime::choose(request.gpu) {
        exit_soon();
        return Err(Failure(StatusCode::SERVICE_UNAVAILABLE, "Headless Koharu is restarting to move to another device; try again".to_owned()));
    }
    koharu_runtime::device().await.map_err(ours)?;
    Ok(StatusCode::NO_CONTENT)
}

/// Drops the named scans now, before their life ends; an unknown id is
/// passed over (it has gone already).
async fn drop_scans(State(app): State<Arc<App>>, Json(request): Json<DropRequest>) -> StatusCode {
    let mut scans = app.scans.lock();
    for id in &request.scans {
        scans.remove(id);
    }
    StatusCode::NO_CONTENT
}

/// Lets go of the GPU: the process exits once it has answered, which frees
/// every byte libtorch and CUDA held, and Docker starts a fresh one. Scans
/// go with it. A process that was never put on a device holds neither, so it
/// stays.
async fn unload() -> StatusCode {
    if koharu_runtime::chosen().is_some() {
        exit_soon();
    }
    StatusCode::NO_CONTENT
}

fn exit_soon() {
    EXITING.store(true, Ordering::SeqCst);
    tokio::spawn(async {
        tokio::time::sleep(Duration::from_millis(200)).await;
        std::process::exit(0);
    });
}

/// Refuses work once the process is about to exit.
fn ensure_staying() -> Result<(), Failure> {
    if EXITING.load(Ordering::SeqCst) {
        return Err(Failure(StatusCode::SERVICE_UNAVAILABLE, "Headless Koharu is restarting; try again".to_owned()));
    }
    Ok(())
}

/// Refuses work before the host has loaded Headless Koharu on a device, or
/// once the process is about to exit.
fn ensure_loaded() -> Result<(), Failure> {
    ensure_staying()?;
    match koharu_runtime::chosen() {
        Some(_) => Ok(()),
        None => Err(Failure(StatusCode::SERVICE_UNAVAILABLE, "Headless Koharu isn't loaded".to_owned())),
    }
}

/// The pipeline's settings: Koharu's defaults, as the desktop app starts
/// with (Koharu Layout HighRes, Hayai OCR, LaMa, no style detection, so every
/// line is lettered in the antique face, CCWildWords); a read may ask for
/// style detection.
fn app_config() -> PipelineConfig {
    PipelineConfig::default()
}

/// Refuses what isn't a picture the renderer can hold, before any model sees it.
fn ensure_picture(bytes: &[u8]) -> Result<(), Failure> {
    if bytes.is_empty() {
        return Err(bad("send the picture's bytes as the body"));
    }
    let reader = koharu_renderer::image_reader(bytes).map_err(|_| bad("that isn't a picture"))?;
    let (width, height) = reader.into_dimensions().map_err(|_| bad("that isn't a picture Headless Koharu can read"))?;
    if width < 16 || height < 16 || width > 16_384 || height > 16_384 {
        return Err(bad(format!("a {width}×{height} picture is outside 16 to 16,384 pixels a side")));
    }
    Ok(())
}

/// The picture as it is seen, as a PNG where that differs from its bytes:
/// one a camera stored turned, with a tag that says how, is turned, and one
/// with clear pixels is laid on a plain ground (`on_ground`). Koharu's
/// decoders ignore the tag and drop the transparency, which leaves whatever
/// colour the clear pixels hold, often black; detection, the crops and the
/// lettering all read these bytes.
fn as_seen(bytes: Bytes) -> Result<Bytes, Failure> {
    let unreadable = || bad("that isn't a picture Headless Koharu can read");
    let mut decoder = koharu_renderer::image_reader(&bytes).ok().and_then(|reader| reader.into_decoder().ok()).ok_or_else(unreadable)?;
    // A tag that can't be read turns nothing.
    let turn = decoder.orientation().unwrap_or(Orientation::NoTransforms);
    let alpha = decoder.color_type().has_alpha();
    if turn == Orientation::NoTransforms && !alpha {
        return Ok(bytes.clone());
    }
    let mut picture = image::DynamicImage::from_decoder(decoder).map_err(|_| unreadable())?;
    let clear = alpha.then(|| picture.to_rgba8()).filter(|pixels| pixels.pixels().any(|pixel| pixel[3] < u8::MAX));
    if let Some(pixels) = clear {
        picture = on_ground(&pixels).into();
    } else if turn == Orientation::NoTransforms {
        return Ok(bytes.clone());
    }
    picture.apply_orientation(turn);
    let mut png = Vec::new();
    picture.write_to(&mut Cursor::new(&mut png), image::ImageFormat::Png).map_err(|error| ours(error.into()))?;
    Ok(png.into())
}

/// A picture with clear pixels laid on white, or on black when what it shows
/// is itself light (a white logo), which white would hide.
fn on_ground(pixels: &image::RgbaImage) -> image::RgbImage {
    let (mut light, mut seen) = (0u64, 0u64);
    for image::Rgba([r, g, b, alpha]) in pixels.pixels().copied() {
        light += (u64::from(r) * 299 + u64::from(g) * 587 + u64::from(b) * 114) / 1000 * u64::from(alpha);
        seen += u64::from(alpha);
    }
    let ground: u32 = if light > seen * 200 { 0 } else { 255 };
    image::RgbImage::from_fn(pixels.width(), pixels.height(), |x, y| {
        let image::Rgba([r, g, b, alpha]) = *pixels.get_pixel(x, y);
        let over = |colour: u8| ((u32::from(colour) * u32::from(alpha) + ground * (255 - u32::from(alpha)) + 127) / 255) as u8;
        image::Rgb([over(r), over(g), over(b)])
    })
}

/// A box of the picture as a PNG, base64.
fn crop(pixels: &image::RgbImage, [x, y, width, height]: [i64; 4]) -> Result<String> {
    use base64::Engine as _;
    let (x, y) = ((x as u32).min(pixels.width() - 1), (y as u32).min(pixels.height() - 1));
    let (width, height) = ((width as u32).clamp(1, pixels.width() - x), (height as u32).clamp(1, pixels.height() - y));
    let cut = image::imageops::crop_imm(pixels, x, y, width, height).to_image();
    let mut png = Vec::new();
    cut.write_to(&mut Cursor::new(&mut png), image::ImageFormat::Png)?;
    Ok(base64::engine::general_purpose::STANDARD.encode(png))
}

/// Block `id` of the project.
fn block(project: &Project, id: LayerId) -> Result<&koharu_scene::Block> {
    match &project.layer(id)?.content {
        koharu_scene::Content::Block(block) => Ok(block),
        _ => anyhow::bail!("a line's layer isn't a block"),
    }
}

/// The ops setting each line given a size or a fit at it, over what
/// placement chose; every other line, and the rest of this one, stay as
/// placed. A size given to a line placement left filling its room (best
/// fit, which grows past any size) also stops it growing: it shrinks to fit
/// from that size instead. A picture's lines are each set in their own
/// source's box instead of placement's room (`in_own_box`).
fn overrides(project: &Project, route: Route, lettered: &[Lettered], lines: &[LayerId]) -> Result<Vec<Op>> {
    let mut ops = Vec::new();
    for each in lettered {
        let id = lines[each.line - 1];
        let block = block(project, id)?;
        let Some(translation) = &block.translation else {
            // Placement wrote nothing: the translation was the source given back.
            continue;
        };
        let patch = match route {
            Route::Picture => in_own_box(block, each, &neighbours(project, id, lines)?)?,
            Route::Comic if each.size.is_none() && each.fit.is_none() => continue,
            Route::Comic => {
                let mut patch = serde_json::json!({});
                if let Some(size) = each.size {
                    patch["style"] = serde_json::json!({"chars": {"size": size}});
                }
                let fills = matches!(
                    translation.frame,
                    Frame::Box { fit: koharu_scene::Fit::Best, .. } | Frame::Path { fit: koharu_scene::PathFit::Best, .. }
                );
                let fit = each.fit.or((each.size.is_some() && fills).then_some(Fit::Shrink));
                if let Some(fit) = fit {
                    let variant = match translation.frame {
                        Frame::Path { .. } => "path",
                        Frame::Box { .. } => "box",
                        // A point text has no room to fit.
                        Frame::Point => continue,
                    };
                    patch["frame"] = serde_json::json!({ variant: { "fit": fit } });
                }
                patch
            }
        };
        ops.push(Op::UpdateLayer { layer: id.into(), patch: serde_json::json!({ "translation": patch }) });
    }
    Ok(ops)
}

/// Of a picture line's size, how far its box grows each side to letter in:
/// a sign's English runs longer than its Chinese, and a box cut to the ink
/// left none of the air around it.
const PICTURE_AIR: f64 = 0.25;

/// Of a picture line's box across its lines, its size when the source's
/// size wasn't measured: a line's box holds its em and a little air.
const PICTURE_EM: f64 = 0.8;

/// The family a picture's lines are lettered in: three of its faces are
/// among the host's font files (host/src/koharu.ts).
const PICTURE_FACE: &str = "Helvetica Neue LT Pro";

/// The source boxes of every line on the page but `own`, each with its
/// turn: lettered or kept, a line's text stays clear of them.
fn neighbours(project: &Project, own: LayerId, lines: &[LayerId]) -> Result<Vec<(koharu_scene::Bounds, koharu_scene::Projection)>> {
    let mut boxes = Vec::new();
    for &id in lines.iter().filter(|&&id| id != own) {
        let source = &block(project, id)?.source;
        if let Frame::Box { bounds, .. } = &source.frame {
            boxes.push((*bounds, source.transform));
        }
    }
    Ok(boxes)
}

/// `room`, a box in a line's own coordinates (turned by `turn` onto the
/// page), cut back from each of `neighbours` it reaches into: on the side
/// it lies, to where the two lines' boxes meet, or halfway through where
/// they overlap, as a detector's loose boxes of stacked lines do. Grown
/// for air, a sign's line ran over the kept English under it, and its own
/// box over a tilted line beside it (on Lunasa).
fn clear_of(
    mut room: koharu_scene::Bounds,
    own: koharu_scene::Bounds,
    turn: &koharu_scene::Projection,
    neighbours: &[(koharu_scene::Bounds, koharu_scene::Projection)],
) -> koharu_scene::Bounds {
    // Page to own coordinates: the turn undone (a source's turn is a
    // rotation; a perspective one isn't cut).
    let Some([a, b, c, d, e, f]) = turn.affine().map(|affine| affine.inverse().as_coeffs()) else {
        return room;
    };
    let back = |(x, y): (f64, f64)| (a * x + c * y + e, b * x + d * y + f);
    let (mut x0, mut y0, mut x1, mut y1) = (room.x, room.y, room.x + room.width, room.y + room.height);
    let (centre_x, centre_y) = (own.x + own.width / 2.0, own.y + own.height / 2.0);
    for (bounds, transform) in neighbours {
        // Its own four corners, turned onto the page and back into ours: the
        // page box around a turned neighbour is far taller than it, and cut
        // a sign's tilted lines, each beside two others, to nothing (on
        // Lunasa, 5 pixel text in a 60 pixel line's box).
        let (left, top, right, bottom) = (bounds.x, bounds.y, bounds.x + bounds.width, bounds.y + bounds.height);
        let Some(corners) = [(left, top), (right, top), (left, bottom), (right, bottom)]
            .into_iter()
            .map(|corner| transform.map(corner.into()).map(|point| back((point.x, point.y))))
            .collect::<Option<Vec<_>>>()
        else {
            continue;
        };
        let (ox0, ox1) = corners.iter().fold((f64::MAX, f64::MIN), |(lo, hi), &(x, _)| (lo.min(x), hi.max(x)));
        let (oy0, oy1) = corners.iter().fold((f64::MAX, f64::MIN), |(lo, hi), &(_, y)| (lo.min(y), hi.max(y)));
        if ox1 <= x0 || ox0 >= x1 || oy1 <= y0 || oy0 >= y1 {
            continue;
        }
        // Cut along the axis the two lie further apart on, for their sizes.
        let (other_x, other_y) = ((ox0 + ox1) / 2.0, (oy0 + oy1) / 2.0);
        let apart_x = (other_x - centre_x).abs() / (own.width + ox1 - ox0);
        let apart_y = (other_y - centre_y).abs() / (own.height + oy1 - oy0);
        let cut = |near: f64, far: f64, centre: f64| if far >= near { far } else { ((near + far) / 2.0).max(centre) };
        if apart_x >= apart_y {
            if other_x > centre_x {
                x1 = x1.min(cut(own.x + own.width, ox0, centre_x));
            } else {
                x0 = x0.max(-cut(-own.x, -ox1, -centre_x));
            }
        } else if other_y > centre_y {
            y1 = y1.min(cut(own.y + own.height, oy0, centre_y));
        } else {
            y0 = y0.max(-cut(-own.y, -oy1, -centre_y));
        }
    }
    room = koharu_scene::Bounds { x: x0, y: y0, width: (x1 - x0).max(1.0), height: (y1 - y0).max(1.0) };
    room
}

/// The patch lettering a picture's line, `block`, in its source's box,
/// turned as its source is, grown by `PICTURE_AIR` of its size each side
/// but clear of its `neighbours` (`clear_of`), centred, horizontal, at the size asked or its source's, shrinking to fit
/// unless asked not to, in `PICTURE_FACE` and its source's ink. Placement's
/// room for a text outside a balloon is the widest free box around it,
/// which on a sign is the whole sign, and its size the page's, which every
/// other line has a say in: in its own box a line is lettered the same
/// whatever else is, and runs past its box only when it can't fit there,
/// which the report says.
fn in_own_box(
    block: &koharu_scene::Block,
    each: &Lettered,
    neighbours: &[(koharu_scene::Bounds, koharu_scene::Projection)],
) -> Result<serde_json::Value> {
    let source = &block.source;
    let Frame::Box { bounds, .. } = &source.frame else {
        anyhow::bail!("line {}'s source has no box", each.line);
    };
    let across = match source.direction {
        Direction::Vertical => bounds.width,
        Direction::Horizontal => bounds.height,
    };
    let size = each.size.or(source.style.chars.size).unwrap_or(PICTURE_EM * across);
    let air = PICTURE_AIR * size;
    // In Helvetica Neue (the operator's pick for signs and documents), bold
    // where the source is heavy, else medium, in the ink of the text it
    // replaces, with no outline: a comic's lettering looks wrong on a sign.
    let heavy = source.style.chars.weight.is_some_and(|weight| weight >= 600);
    let mut chars = serde_json::json!({
        "family": PICTURE_FACE,
        "weight": if heavy { 700 } else { 500 },
        "italic": false,
        "size": size,
        "stroke": null,
        "stroke_width": null,
    });
    if let Some(fill) = source.style.chars.fill {
        chars["fill"] = serde_json::json!(fill);
    }
    let grown = koharu_scene::Bounds { x: bounds.x - air, y: bounds.y - air, width: bounds.width + 2.0 * air, height: bounds.height + 2.0 * air };
    let room = clear_of(grown, *bounds, &source.transform, neighbours);
    Ok(serde_json::json!({
        "frame": {
            "box": {
                "bounds": {"x": room.x, "y": room.y, "width": room.width, "height": room.height},
                "fit": each.fit.unwrap_or(Fit::Shrink),
                "anchor": "center",
            },
            "path": null,
        },
        "transform": source.transform,
        "direction": "horizontal",
        "style": {"chars": chars, "align": "center"},
    }))
}

/// The page's picture, as the scan read it.
fn background(session: &Session, page: PageId) -> Result<image::RgbImage> {
    let file = session.project().page(page)?.background.as_ref().context("the page has no picture")?.file;
    let bytes = session.file(&file)?;
    Ok(koharu_renderer::image_reader(&bytes)?.decode()?.to_rgb8())
}

/// Of a picture line's size, the most its room grows into free space on
/// each side: as much again as a line, for a second line to wrap onto.
const FREE_REACH: f64 = 1.0;

/// Of the pixels along a strip the room grows over, the share that must be
/// its ground for the strip to be free: a sign's grain and a few specks
/// pass, a panel's edge, an arrow or another line's ink doesn't.
const FREE_SHARE: f64 = 0.97;

/// The least a pixel may stray from the ground's colour, in any channel,
/// and still be ground; a grainier ground's own spread raises it.
const FREE_TOLERANCE: f64 = 16.0;

/// Each of a picture's lines that shrinks to fit and runs past its room at
/// its set size, given its room grown into the free space around it
/// (`free_space`) and still clear of every other line (`clear_of`), so a
/// long translation wraps onto a second line, or runs longer, where the
/// sign has room, before it shrinks: a sign's English often needs twice
/// its Chinese's length, and its box cut to the Chinese came out at a
/// quarter of its size where the panel around it stood empty (on Lunasa).
/// The operator's pick (2026-12-08): grow into free space, and past that
/// shrink as before (`fit_down`).
fn into_free_space(renderer: &Renderer, session: &mut Session, page: PageId, lettered: &[Lettered], lines: &[LayerId]) -> Result<()> {
    let project = session.project();
    let mut overflowing = Vec::new();
    for each in lettered.iter().filter(|each| each.fit != Some(Fit::None)) {
        if report(renderer, &project, each.line, lines[each.line - 1])?.overflows {
            overflowing.push(lines[each.line - 1]);
        }
    }
    if overflowing.is_empty() {
        return Ok(());
    }
    // Decoded only when a line needs it: a large picture's pixels are
    // hundreds of megabytes on top of the renderer's own.
    let pixels = &background(session, page)?;
    let mut ops = Vec::new();
    for id in overflowing {
        let block = block(&project, id)?;
        let (Frame::Box { bounds: own, .. }, Some(translation)) = (&block.source.frame, &block.translation) else {
            continue;
        };
        let Frame::Box { bounds: room, .. } = &translation.frame else {
            continue;
        };
        let size = translation.style.chars.size.unwrap_or(own.height);
        let grown = free_space(pixels, *own, *room, &block.source.transform, FREE_REACH * size);
        let grown = clear_of(grown, *own, &block.source.transform, &neighbours(&project, id, lines)?);
        if grown != *room {
            ops.push(Op::UpdateLayer {
                layer: id.into(),
                patch: serde_json::json!({"translation": {"frame": {"box": {"bounds": {
                    "x": grown.x, "y": grown.y, "width": grown.width, "height": grown.height,
                }}}}}),
            });
        }
    }
    drop(project);
    if !ops.is_empty() {
        session.apply(Edit { label: "Fit".to_owned(), ops })?;
    }
    Ok(())
}

/// `room`, a box in a line's own coordinates turned onto `pixels` by
/// `turn`, grown on each side, a pixel at a time and at most `reach`, while
/// the strip it would take is the ground of the line's own box `own`: at
/// least `FREE_SHARE` of the strip's pixels within the ground's tolerance
/// of its colour, and on the picture. A panel's edge, an icon, an arrow,
/// another line or the end of the sign stops it. The ground is read inside
/// the line's box, past its glyphs: a room's edge on a crowded sign runs
/// through other lines and the sky, and a ground read there let a line
/// grow across both (measured on the Hutong sign).
fn free_space(pixels: &image::RgbImage, own: koharu_scene::Bounds, room: koharu_scene::Bounds, turn: &koharu_scene::Projection, reach: f64) -> koharu_scene::Bounds {
    let Some([a, b, c, d, e, f]) = turn.affine().map(|affine| affine.as_coeffs()) else {
        return room;
    };
    let (width, height) = (f64::from(pixels.width()), f64::from(pixels.height()));
    let at = |x: f64, y: f64| -> Option<[f64; 3]> {
        let (px, py) = (a * x + c * y + e, b * x + d * y + f);
        (px >= 0.0 && py >= 0.0 && px < width && py < height).then(|| pixels.get_pixel(px as u32, py as u32).0.map(f64::from))
    };
    // Points a pixel apart along a segment of the room's frame.
    let along = |(x0, y0): (f64, f64), (x1, y1): (f64, f64)| {
        let steps = (x1 - x0).abs().max((y1 - y0).abs()).ceil().max(1.0) as usize;
        (0..=steps).map(move |step| {
            let t = step as f64 / steps as f64;
            (x0 + t * (x1 - x0), y0 + t * (y1 - y0))
        })
    };
    // The ground: in the line's own box, the larger side of an Otsu split
    // of its pixels' brightness, the glyphs the smaller; its colour their
    // median, its tolerance twice their 90th percentile off it.
    let mut inside = Vec::new();
    let mut y = own.y;
    while y < own.y + own.height {
        let mut x = own.x;
        while x < own.x + own.width {
            inside.extend(at(x, y));
            x += 1.0;
        }
        y += 1.0;
    }
    if inside.is_empty() {
        return room;
    }
    let luma = |color: &[f64; 3]| ((color[0] + color[1] + color[2]) / 3.0) as u8;
    let mut histogram = [0u32; 256];
    for color in &inside {
        histogram[usize::from(luma(color))] += 1;
    }
    let level = otsu(&histogram);
    let (dark, light): (Vec<[f64; 3]>, Vec<[f64; 3]>) = inside.into_iter().partition(|color| luma(color) <= level);
    let ground_pixels = if dark.len() >= light.len() { dark } else { light };
    let ground: [f64; 3] = [0, 1, 2].map(|channel| {
        let mut values: Vec<f64> = ground_pixels.iter().map(|color| color[channel]).collect();
        let middle = values.len() / 2;
        *values.select_nth_unstable_by(middle, f64::total_cmp).1
    });
    let off = |color: [f64; 3]| (0..3).map(|channel| (color[channel] - ground[channel]).abs()).fold(0.0, f64::max);
    let mut spread: Vec<f64> = ground_pixels.iter().map(|&color| off(color)).collect();
    let most = spread.len() * 9 / 10;
    let tolerance = (2.0 * *spread.select_nth_unstable_by(most, f64::total_cmp).1).max(FREE_TOLERANCE);
    let (mut x0, mut y0, mut x1, mut y1) = (room.x, room.y, room.x + room.width, room.y + room.height);
    let free = |strip: &mut dyn Iterator<Item = (f64, f64)>| {
        let (mut all, mut ground) = (0usize, 0usize);
        for (x, y) in strip {
            let Some(color) = at(x, y) else {
                return false;
            };
            all += 1;
            ground += usize::from(off(color) <= tolerance);
        }
        all > 0 && ground as f64 >= FREE_SHARE * all as f64
    };
    let (mut open, mut grown) = ([true; 4], 0.0);
    while grown < reach && open.iter().any(|&side| side) {
        grown += 1.0;
        if open[0] && free(&mut along((x0, y0 - 1.0), (x1, y0 - 1.0))) { y0 -= 1.0 } else { open[0] = false }
        if open[1] && free(&mut along((x0, y1 + 1.0), (x1, y1 + 1.0))) { y1 += 1.0 } else { open[1] = false }
        if open[2] && free(&mut along((x0 - 1.0, y0), (x0 - 1.0, y1))) { x0 -= 1.0 } else { open[2] = false }
        if open[3] && free(&mut along((x1 + 1.0, y0), (x1 + 1.0, y1))) { x1 += 1.0 } else { open[3] = false }
    }
    koharu_scene::Bounds { x: x0, y: y0, width: x1 - x0, height: y1 - y0 }
}

/// Otsu's threshold of a histogram: the level splitting it into the two
/// classes furthest apart for their sizes.
fn otsu(histogram: &[u32; 256]) -> u8 {
    let total: f64 = histogram.iter().map(|&count| f64::from(count)).sum();
    let sum: f64 = histogram.iter().enumerate().map(|(level, &count)| level as f64 * f64::from(count)).sum();
    let (mut below, mut below_sum, mut best, mut level) = (0.0, 0.0, -1.0, 0u8);
    for (at, &count) in histogram.iter().enumerate() {
        below += f64::from(count);
        below_sum += at as f64 * f64::from(count);
        let above = total - below;
        if below == 0.0 || above == 0.0 {
            continue;
        }
        let apart = below * above * (below_sum / below - (sum - below_sum) / above).powi(2);
        if apart > best {
            (best, level) = (apart, at as u8);
        }
    }
    level
}

/// Of the times a picture's line that still runs past its room is set
/// again at the size it shrank to, the most: each halves it again, so six
/// take a line to 1/128 of its size, past `SIZES`' floor from any size.
const FIT_ROUNDS: usize = 6;

/// Each of a picture's lines that shrinks to fit (`fit` not `none`) and
/// still runs past its room, set again at the size it shrank to, so it
/// shrinks on from there, until it fits or reaches `SIZES`' floor. Koharu
/// stops shrinking at half a text's size and lets the rest run past, which
/// on a sign ran over the lines beside it: the operator chose (2026-12-08)
/// that a sign's or document's line always fits its box, its report saying
/// when that left it small. What still runs past at the floor is reported
/// as overflowing.
fn fit_down(renderer: &Renderer, session: &mut Session, lettered: &[Lettered], lines: &[LayerId]) -> Result<()> {
    for _ in 0..FIT_ROUNDS {
        let project = session.project();
        let mut ops = Vec::new();
        for each in lettered.iter().filter(|each| each.fit != Some(Fit::None)) {
            let id = lines[each.line - 1];
            let drawn = report(renderer, &project, each.line, id)?;
            if drawn.overflows && drawn.size > *SIZES.start() {
                let size = drawn.size.max(*SIZES.start());
                ops.push(Op::UpdateLayer {
                    layer: id.into(),
                    patch: serde_json::json!({"translation": {"style": {"chars": {"size": size}}}}),
                });
            }
        }
        if ops.is_empty() {
            break;
        }
        session.apply(Edit { label: "Fit".to_owned(), ops })?;
    }
    Ok(())
}

/// What line `line`, block `id`, drew as: its size, its fit and whether it
/// runs past its room, as the renderer lays it out. A line whose
/// translation was the source given back has none and keeps its own
/// lettering, so it reports size 0.
fn report(renderer: &Renderer, project: &Project, line: usize, id: LayerId) -> Result<Report> {
    let block = block(project, id)?;
    let Some(translation) = &block.translation else {
        return Ok(Report { line, size: 0.0, fit: Fit::Shrink, overflows: false, small: false, uncovered: 0 });
    };
    let fit = match &translation.frame {
        Frame::Path { fit: koharu_scene::PathFit::None, .. } | Frame::Box { fit: koharu_scene::Fit::None, .. } | Frame::Point => Fit::None,
        _ => Fit::Shrink,
    };
    let laid = renderer.layout(project, id, translation)?;
    let (size, overflows, uncovered) = laid.map_or((0.0, false, 0), |laid| {
        (laid.runs.iter().map(|run| f64::from(run.size)).fold(0.0, f64::max), laid.overflowed, laid.uncovered.len())
    });
    Ok(Report { line, size: (size * 10.0).round() / 10.0, fit, overflows, small: false, uncovered })
}

/// The refusal of the lines whose translations have characters their face
/// can't draw, which Koharu draws as boxes (on Lunasa, a menu's dish name
/// kept in Chinese, in Helvetica): no other face stands in for it, as the
/// operator ruled out fallback fonts. It counts them, never quoting them.
fn uncovered(reports: &[Report]) -> Option<Failure> {
    let refused: Vec<String> = reports
        .iter()
        .filter(|each| each.uncovered > 0)
        .map(|each| format!("line {} ({} characters)", each.line, each.uncovered))
        .collect();
    (!refused.is_empty()).then(|| {
        bad(format!(
            "the lettering's font has no glyphs for some characters of {}: give those lines in letters it has, such as their translation or a romanisation",
            refused.join(", ")
        ))
    })
}

/// `session` taken back to `before`, a step of its history and the
/// revision it had there; false when the history no longer holds it (Koharu
/// keeps 20 steps, and a letter call takes up to about 10), leaving it as
/// near as it reaches.
fn go_back(session: &mut Session, before: &(usize, koharu_scene::Revision)) -> Result<bool> {
    let (step, revision) = before;
    session.go_to((*step).min(session.history().current))?;
    Ok(session.revision() == *revision)
}

/// Each line named once, in range, with a translation of sane length.
fn ensure_lines(lines: &[Lettered], count: usize) -> Result<(), Failure> {
    if lines.is_empty() {
        return Err(bad("give at least one line's translation"));
    }
    let mut seen = BTreeSet::new();
    for each in lines {
        if each.line == 0 || each.line > count {
            return Err(bad(format!("line {} isn't one of the picture's {count} lines", each.line)));
        }
        if !seen.insert(each.line) {
            return Err(bad(format!("line {} is given twice", each.line)));
        }
        if each.to.trim().is_empty() || each.to.chars().count() > MAX_LINE {
            return Err(bad(format!("line {}'s translation must have 1 to {MAX_LINE} characters", each.line)));
        }
        if let Some(size) = each.size
            && !SIZES.contains(&size)
        {
            return Err(bad(format!("line {}'s size must be {} to {} pixels", each.line, SIZES.start(), SIZES.end())));
        }
    }
    Ok(())
}

/// A session in memory holding the picture as its one page.
fn import(bytes: &[u8]) -> Result<(Session, PageId)> {
    let mut meta = Meta::default();
    for (kernel, faces) in RendererConfig::default().styles {
        meta.styles.insert(kernel, faces.into_iter().collect());
    }
    let mut session = Session::in_memory(meta)?;
    let background = Some(Hash::of(bytes));
    session.apply(Edit {
        label: "Import".to_owned(),
        ops: vec![
            Op::AddFile { bytes: bytes.to_vec() },
            Op::AddPage { id: None, index: 0, size: None, background, region: None },
        ],
    })?;
    let page = session.project().pages().next().map(|page| page.id).context("the import made a page")?;
    Ok((session, page))
}

/// Runs `stages` on `target` and waits for the run to end; a failed stage's
/// reason is the error.
async fn run(app: &App, session: &Arc<Mutex<Session>>, target: Target, stages: impl IntoIterator<Item = Stage>, config: Option<PipelineConfig>) -> Result<(), Failure> {
    let request = Request { target, stages: stages.into_iter().collect(), config };
    let run = app.pipeline.run(Arc::clone(session), request).map_err(|error| ours(error.into()))?;
    let events = app.pipeline.history(run, RUN_LIMIT).await.map_err(|error| ours(error.into()))?;
    match events.last() {
        Some(Event::Ended { outcome: Outcome::Done, .. }) => Ok(()),
        Some(Event::Ended { outcome: Outcome::Failed { stage, reason, .. }, .. }) => Err(ours(anyhow::anyhow!("{stage} failed: {reason}"))),
        Some(Event::Ended { outcome: Outcome::Stopped, .. }) => Err(ours(anyhow::anyhow!("the run was stopped"))),
        _ => {
            app.pipeline.stop();
            Err(ours(anyhow::anyhow!("the run took longer than {} seconds", RUN_LIMIT.as_secs())))
        }
    }
}

/// Keeps `scan`, dropping scans past their life and the least recently used
/// past `SCANS`.
fn keep(app: &App, id: Uuid, scan: Scan) {
    let mut scans = app.scans.lock();
    scans.retain(|_, scan| !scan.expired());
    while scans.len() >= SCANS {
        let Some(oldest) = scans.iter().min_by_key(|(_, scan)| scan.used).map(|(id, _)| *id) else {
            break;
        };
        scans.remove(&oldest);
    }
    scans.insert(id, scan);
}

#[cfg(test)]
mod tests {
    use super::*;

    fn line(line: usize, to: &str) -> Lettered {
        Lettered { line, to: to.to_owned(), size: None, fit: None }
    }

    #[test]
    fn lines_must_be_in_range_once_each_and_not_blank() {
        assert!(ensure_lines(&[line(1, "Hi")], 2).is_ok());
        assert!(ensure_lines(&[], 2).is_err());
        assert!(ensure_lines(&[line(0, "Hi")], 2).is_err());
        assert!(ensure_lines(&[line(3, "Hi")], 2).is_err());
        assert!(ensure_lines(&[line(1, "Hi"), line(1, "Yo")], 2).is_err());
        assert!(ensure_lines(&[line(1, "  ")], 2).is_err());
        assert!(ensure_lines(&[line(1, &"a".repeat(MAX_LINE + 1))], 2).is_err());
        assert!(ensure_lines(&[Lettered { size: Some(14.0), ..line(1, "Hi") }], 2).is_ok());
        assert!(ensure_lines(&[Lettered { size: Some(2.0), ..line(1, "Hi") }], 2).is_err());
    }

    #[test]
    fn a_read_says_what_the_picture_is_and_a_line_its_fit() {
        let query: ReadQuery = serde_json::from_value(serde_json::json!({"as": "picture"})).unwrap();
        assert_eq!(query.route, Route::Picture);
        assert!(serde_json::from_value::<ReadQuery>(serde_json::json!({})).is_err());
        assert!(serde_json::from_value::<ReadQuery>(serde_json::json!({"as": "photo"})).is_err());
        let line: Lettered = serde_json::from_value(serde_json::json!({"line": 1, "to": "Hi", "size": 14, "fit": "shrink"})).unwrap();
        assert_eq!((line.size, line.fit), (Some(14.0), Some(Fit::Shrink)));
        assert!(serde_json::from_value::<Lettered>(serde_json::json!({"line": 1, "to": "Hi", "fit": "best"})).is_err());
    }

    #[test]
    fn a_picture_line_is_lettered_in_its_own_box_at_its_own_size() {
        let block = |size: serde_json::Value| -> koharu_scene::Block {
            serde_json::from_value(serde_json::json!({"source": {
                "frame": {"box": {"bounds": {"x": 100.0, "y": 50.0, "width": 200.0, "height": 20.0}}},
                "style": {"chars": {"size": size}},
            }}))
            .unwrap()
        };
        let patch = in_own_box(&block(serde_json::json!(16.0)), &line(1, "Exit"), &[]).unwrap();
        let frame: Frame = serde_json::from_value(serde_json::json!({"box": patch["frame"]["box"]})).unwrap();
        let Frame::Box { bounds, fit, anchor } = frame else { panic!("not a box") };
        // A quarter of its 16 px each side.
        assert_eq!((bounds.x, bounds.y, bounds.width, bounds.height), (96.0, 46.0, 208.0, 28.0));
        assert_eq!((fit, anchor), (koharu_scene::Fit::Shrink, koharu_scene::Anchor::Center));
        let style: koharu_scene::TextStyle = serde_json::from_value(patch["style"].clone()).unwrap();
        assert_eq!(style.chars.size, Some(16.0));
        assert_eq!((style.chars.family.as_deref(), style.chars.weight, style.chars.stroke), (Some(PICTURE_FACE), Some(500), None));
        // The size asked wins, and a source with none measured takes its box's.
        let asked = in_own_box(&block(serde_json::json!(16.0)), &Lettered { size: Some(12.0), fit: Some(Fit::None), ..line(1, "Exit") }, &[]).unwrap();
        assert_eq!((asked["style"]["chars"]["size"].as_f64(), asked["frame"]["box"]["fit"].as_str()), (Some(12.0), Some("none")));
        let unmeasured = in_own_box(&block(serde_json::Value::Null), &line(1, "Exit"), &[]).unwrap();
        assert_eq!(unmeasured["style"]["chars"]["size"].as_f64(), Some(16.0));
    }

    #[test]
    fn a_picture_line_keeps_clear_of_the_lines_beside_it() {
        let at = |x: f64, y: f64, width: f64, height: f64| koharu_scene::Bounds { x, y, width, height };
        let level = koharu_scene::Projection::default();
        let own = at(100.0, 50.0, 200.0, 20.0);
        let grown = at(95.0, 45.0, 210.0, 30.0);
        // Alone, it has all its air.
        assert_eq!(clear_of(grown, own, &level, &[]), grown);
        // A kept line just under it takes the air below; one it overlaps
        // (a detector's loose boxes) cuts halfway into the overlap.
        let under = clear_of(grown, own, &level, &[(at(110.0, 72.0, 100.0, 10.0), level)]);
        assert_eq!((under.y, under.y + under.height), (45.0, 72.0));
        let overlapping = clear_of(grown, own, &level, &[(at(110.0, 66.0, 100.0, 10.0), level)]);
        assert_eq!(overlapping.y + overlapping.height, 68.0);
        // A line to its right takes the air on that side only.
        let beside = clear_of(grown, own, &level, &[(at(302.0, 50.0, 40.0, 20.0), level)]);
        assert_eq!((beside.x, beside.x + beside.width, beside.y, beside.height), (95.0, 302.0, 45.0, 30.0));
        // A line far away changes nothing.
        assert_eq!(clear_of(grown, own, &level, &[(at(400.0, 300.0, 50.0, 20.0), level)]), grown);
    }

    #[test]
    fn a_tilted_line_keeps_clear_of_the_tilted_lines_above_and_below_it() {
        // A sign's lines in perspective: three 280 by 60 boxes, each turned
        // 20° about its own centre, stacked 70 apart across them.
        let (sin, cos) = (-20f64).to_radians().sin_cos();
        let line = |shift: f64| {
            let (x, y) = (500.0 - shift * sin, 500.0 + shift * cos);
            let turn: koharu_scene::Projection = serde_json::from_value(serde_json::json!([
                [cos, -sin, x - cos * x + sin * y],
                [sin, cos, y - sin * x - cos * y],
                [0.0, 0.0, 1.0],
            ]))
            .unwrap();
            (koharu_scene::Bounds { x: x - 140.0, y: y - 30.0, width: 280.0, height: 60.0 }, turn)
        };
        let (own, turn) = line(0.0);
        let grown = koharu_scene::Bounds { x: own.x - 20.0, y: own.y - 20.0, width: own.width + 40.0, height: own.height + 40.0 };
        let room = clear_of(grown, own, &turn, &[line(-70.0), line(70.0)]);
        // Its air reaches theirs, 10 off each side, and stops there.
        assert!((room.y - (own.y - 10.0)).abs() < 1e-6 && (room.height - (own.height + 20.0)).abs() < 1e-6, "{room:?}");
        assert_eq!((room.x, room.width), (grown.x, grown.width));
    }

    #[test]
    fn a_line_grows_into_the_free_ground_around_it_and_stops_at_a_panels_edge() {
        // A grainy blue panel from y 20 to 180, its white edge rows above
        // and below, an icon at x 300 to 330 beside the line.
        let pixels = image::RgbImage::from_fn(400, 200, |x, y| {
            if !(20..180).contains(&y) {
                image::Rgb([240, 240, 240])
            } else if (300..330).contains(&x) && (80..120).contains(&y) {
                image::Rgb([250, 250, 250])
            } else if (95..105).contains(&y) && (115..235).contains(&x) && x % 12 < 4 {
                // The line's own white glyphs.
                image::Rgb([235, 235, 235])
            } else {
                let grain = ((x * 7 + y * 13) % 9) as u8;
                image::Rgb([20 + grain, 60 + grain, 180 + grain])
            }
        });
        let room = koharu_scene::Bounds { x: 100.0, y: 85.0, width: 150.0, height: 30.0 };
        let level = koharu_scene::Projection::default();
        let own = koharu_scene::Bounds { x: 110.0, y: 90.0, width: 130.0, height: 20.0 };
        let grown = free_space(&pixels, own, room, &level, 100.0);
        // Up and down to the panel's edge; left as far as it may reach;
        // right to the icon.
        assert_eq!((grown.y, grown.y + grown.height), (20.0, 179.0));
        assert_eq!((grown.x, grown.x + grown.width), (0.0, 299.0));
        // A reach of 10 lets it grow 10 each side at most.
        let near = free_space(&pixels, own, room, &level, 10.0);
        assert_eq!((near.x, near.y, near.width, near.height), (90.0, 75.0, 170.0, 50.0));
    }

    #[test]
    fn a_line_its_font_cant_draw_is_refused_by_number() {
        let drawn = |line: usize, uncovered: usize| Report { line, size: 20.0, fit: Fit::Shrink, overflows: false, small: false, uncovered };
        assert!(uncovered(&[drawn(1, 0), drawn(2, 0)]).is_none());
        let Some(Failure(status, message)) = uncovered(&[drawn(1, 0), drawn(96, 3)]) else { panic!("not refused") };
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert!(message.contains("line 96 (3 characters)") && !message.contains("line 1 "), "{message}");
    }

    #[test]
    fn a_scan_goes_back_only_while_its_history_reaches() {
        let mut session = Session::in_memory(Meta::default()).unwrap();
        // Each step adds a page, as each of a letter call's stages changes the project.
        let step = |_: u8, session: &mut Session| {
            let size = serde_json::from_value(serde_json::json!({"width": 8, "height": 8})).unwrap();
            session.apply(Edit { label: "Step".to_owned(), ops: vec![Op::AddPage { id: None, index: 0, size: Some(size), background: None, region: None }] }).unwrap();
        };
        let before = (session.history().current, session.revision());
        (1..=4).for_each(|at| step(at, &mut session));
        assert!(go_back(&mut session, &before).unwrap());
        assert_eq!(session.history().current, 0);
        // Past Koharu's 20 steps the oldest go, and with them the way back.
        (31..=49).for_each(|at| step(at, &mut session));
        let before = (session.history().current, session.revision());
        (50..=54).for_each(|at| step(at, &mut session));
        assert!(!go_back(&mut session, &before).unwrap());
    }

    #[test]
    fn a_photo_stored_on_its_side_is_read_upright() {
        // A JPEG 40 wide and 20 high whose left half is black, and the Exif tag a phone held upright writes (6: turn it
        // 90° clockwise to see it).
        let mut jpeg = Vec::new();
        let stored = image::RgbImage::from_fn(40, 20, |x, _| image::Rgb([if x < 20 { 0 } else { 255 }; 3]));
        stored.write_to(&mut Cursor::new(&mut jpeg), image::ImageFormat::Jpeg).unwrap();
        let plain = Bytes::from(jpeg.clone());
        assert_eq!(as_seen(plain.clone()).unwrap(), plain);
        let exif = b"\xff\xe1\x00\x22Exif\0\0MM\x00\x2a\0\0\0\x08\x00\x01\x01\x12\x00\x03\0\0\0\x01\x00\x06\0\0\0\0\0\0";
        jpeg.splice(2..2, exif.iter().copied());
        let turned = image::load_from_memory(&as_seen(jpeg.into()).unwrap()).unwrap().to_rgb8();
        assert_eq!(turned.dimensions(), (20, 40));
        assert!(turned.get_pixel(10, 5).0[0] < 50 && turned.get_pixel(10, 35).0[0] > 200);
    }

    #[test]
    fn a_logo_on_clear_ground_keeps_its_contrast() {
        // Clear pixels stored as black, as most programs save them, around ink of one colour.
        let logo = |ink: u8| {
            let pixels = image::RgbaImage::from_fn(20, 20, |x, _| if x < 10 { image::Rgba([ink, ink, ink, 255]) } else { image::Rgba([0, 0, 0, 0]) });
            let mut png = Vec::new();
            pixels.write_to(&mut Cursor::new(&mut png), image::ImageFormat::Png).unwrap();
            let seen = image::load_from_memory(&as_seen(png.into()).unwrap()).unwrap();
            assert!(!seen.color().has_alpha());
            (seen.to_rgb8().get_pixel(2, 2).0[0], seen.to_rgb8().get_pixel(15, 2).0[0])
        };
        assert_eq!((logo(10), logo(250)), ((10, 255), (250, 0)));
    }

    #[test]
    fn what_isnt_a_picture_is_refused() {
        assert!(ensure_picture(b"").is_err());
        assert!(ensure_picture(b"not an image").is_err());
    }
}
