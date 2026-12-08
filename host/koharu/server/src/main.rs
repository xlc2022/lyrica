//! Headless Koharu: the model host's picture translator, without a translator.
//!
//! `POST /read` takes a picture's bytes, finds and reads its text with
//! Koharu's detector and OCR, and keeps the picture as a scan in memory for
//! `SCAN_LIFE`. `POST /letter` takes a scan and the caller's translation of
//! some of its lines, cleans those lines away and letters the translations
//! in, as Koharu places them, and answers the picture as a PNG.
//!
//! Nothing is written to a disk: projects are in-memory SQLite, the root
//! file system is read-only, and nothing about a picture's text is logged
//! (only stage names, counts and timings).

use std::{
    collections::{BTreeMap, BTreeSet, HashMap},
    io::Cursor,
    net::SocketAddr,
    sync::Arc,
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
use koharu_pipeline::{Event, Outcome, Pipeline, PipelineConfig, Recognizer, Request, Stage, Target};
use koharu_renderer::{Renderer, RendererConfig};
use koharu_scene::{Direction, Edit, Hash, LayerId, Meta, Op, PageId, Role, Session};
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use uuid::Uuid;

/// How long a scan is kept after its last use.
const SCAN_LIFE: Duration = Duration::from_secs(15 * 60);
/// The most scans kept at once; the least recently used goes first.
const SCANS: usize = 8;
/// The largest picture taken, in bytes (as host-api's own limit for images).
const MAX_BODY: usize = 64 << 20;
/// The longest translation of one line, in characters.
const MAX_LINE: usize = 2_000;
/// How long one run may take before the request fails.
const RUN_LIMIT: Duration = Duration::from_secs(600);

struct Scan {
    session: Arc<Mutex<Session>>,
    page: PageId,
    /// Each line's block, in reading order; line n is `lines[n - 1]`.
    lines: Vec<LayerId>,
    used: Instant,
}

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
    text: String,
    /// The language the reader took it for, as a BCP 47 tag.
    language: String,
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
    /// The OCR model: `hayai-ocr` (the default) or `manga-ocr-ar`.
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
}

/// A failure the caller made (400) or one of ours (500), with a message that
/// never quotes the picture's text.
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
    let router = Router::new()
        .route("/health", get(|| async { "ok" }))
        .route("/read", post(read))
        .route("/letter", post(letter))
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

async fn read(State(app): State<Arc<App>>, Query(query): Query<ReadQuery>, bytes: Bytes) -> Result<Json<Read>, Failure> {
    ensure_loaded()?;
    ensure_picture(&bytes)?;
    let started = Instant::now();
    let (session, page) = import(&bytes).map_err(ours)?;
    let session = Arc::new(Mutex::new(session));
    let mut config = app_config();
    if let Some(recognizer) = query.recognizer {
        config.recognizer.model = recognizer;
    }
    config.detector.style = query.style;
    run(&app, &session, Target::Project, [Stage::Detect, Stage::Recognize], Some(config)).await?;
    let (lines, ids, width, height) = {
        let held = session.lock();
        let project = held.project();
        let view = project.page(page).map_err(|error| ours(error.into()))?;
        let (width, height) = (view.size.width, view.size.height);
        let mut lines = Vec::new();
        let mut ids = Vec::new();
        for (id, block) in project.blocks(page).map_err(|error| ours(error.into()))? {
            let text = block.source.content.text();
            if text.trim().is_empty() {
                continue;
            }
            let Some(bounds) = block.source.bounds() else {
                continue;
            };
            ids.push(id);
            lines.push(Line {
                line: ids.len(),
                bounds: [bounds.x0.round().max(0.0) as i64, bounds.y0.round().max(0.0) as i64, bounds.width().round().max(0.0) as i64, bounds.height().round().max(0.0) as i64],
                vertical: block.source.direction == Direction::Vertical,
                kind: match block.role {
                    Role::Sfx => "sfx",
                    Role::Text => "text",
                },
                text,
                language: block.source.language.to_string(),
            });
        }
        (lines, ids, width, height)
    };
    let scan = Uuid::new_v4();
    keep(&app, scan, Scan { session, page, lines: ids, used: Instant::now() });
    tracing::info!(lines = lines.len(), seconds = started.elapsed().as_secs_f32(), "read");
    Ok(Json(Read { scan, width, height, lines }))
}

async fn letter(State(app): State<Arc<App>>, Json(request): Json<LetterRequest>) -> Result<Response, Failure> {
    ensure_loaded()?;
    let started = Instant::now();
    let (session, page, lines) = {
        let mut scans = app.scans.lock();
        let scan = scans.get_mut(&request.scan).ok_or_else(|| Failure(StatusCode::NOT_FOUND, "that scan is gone (scans last 15 minutes, and a host restart drops them); read the picture again".to_owned()))?;
        scan.used = Instant::now();
        (Arc::clone(&scan.session), scan.page, scan.lines.clone())
    };
    ensure_lines(&request.lines, lines.len())?;
    let language = request.language.as_deref().unwrap_or("en");
    let mut config = app_config();
    config.translator.target = language.parse().map_err(|_| bad(format!("{language} isn't a language tag")))?;
    config.translator.texts = request.lines.iter().map(|each| (lines[each.line - 1], each.to.clone())).collect::<BTreeMap<_, _>>();
    let blocks: Vec<LayerId> = config.translator.texts.keys().copied().collect();
    run(&app, &session, Target::Blocks(blocks), [Stage::Inpaint, Stage::Translate], Some(config)).await?;
    let png = {
        let held = session.lock();
        let frame = app.renderer.render(&held, page).map_err(ours)?;
        let raster = frame.rasterize().map_err(ours)?;
        let mut png = Vec::new();
        raster.image.write_to(&mut Cursor::new(&mut png), image::ImageFormat::Png).map_err(|error| ours(error.into()))?;
        png
    };
    tracing::info!(lines = request.lines.len(), seconds = started.elapsed().as_secs_f32(), "lettered");
    Ok(([(header::CONTENT_TYPE, "image/png")], png).into_response())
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
    if !koharu_runtime::choose(request.gpu) {
        exit_soon();
        return Err(Failure(StatusCode::SERVICE_UNAVAILABLE, "Headless Koharu is restarting to move to another device; try again".to_owned()));
    }
    koharu_runtime::device().await.map_err(ours)?;
    Ok(StatusCode::NO_CONTENT)
}

/// Lets go of the GPU: the process exits once it has answered, which frees
/// every byte libtorch and CUDA held, and Docker starts a fresh one. Scans
/// go with it.
async fn unload() -> StatusCode {
    exit_soon();
    StatusCode::NO_CONTENT
}

fn exit_soon() {
    tokio::spawn(async {
        tokio::time::sleep(Duration::from_millis(200)).await;
        std::process::exit(0);
    });
}

/// Refuses work before the host has loaded Headless Koharu on a device.
fn ensure_loaded() -> Result<(), Failure> {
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
    scans.retain(|_, scan| scan.used.elapsed() < SCAN_LIFE);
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
        Lettered { line, to: to.to_owned() }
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
    }

    #[test]
    fn what_isnt_a_picture_is_refused() {
        assert!(ensure_picture(b"").is_err());
        assert!(ensure_picture(b"not an image").is_err());
    }
}
