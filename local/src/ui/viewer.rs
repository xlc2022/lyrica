//! The file viewer (docs/ux.md, "A file opened from a library"), drawn
//! natively because files stay sealed: a file is decrypted into memory only
//! while it is shown. Text with line numbers and colour, Markdown as prose,
//! pictures fitted or at actual size with Previous and Next, SVG, PDF,
//! HTML through Blitz, clips and sound.

use std::collections::{HashMap, VecDeque};
use std::sync::{Arc, Mutex};

use egui::load::{
    BytesLoadResult, BytesLoader, BytesPoll, ImagePoll, LoadError, SizeHint, SizedTexture, TextureLoadResult, TextureLoader, TexturePoll,
};
use egui::{Align, Layout, RichText, ScrollArea, Ui, vec2};

use super::{Session, widgets as w};
use crate::state::Store;
use crate::theme;

/// Decrypted pictures held for drawing, least recently drawn first, with
/// their estimated decoded CPU+VRAM sizes: at most `KEEP` bytes and
/// `KEEP_COUNT` entries past the ones on screen (`tidy`), so scrolling
/// hundreds of compressed 4K pictures doesn't exhaust RAM or VRAM.
static INCLUDED: Mutex<Pictures> = Mutex::new(Pictures { held: VecDeque::new(), reading: false });

struct Pictures {
    held: VecDeque<Held>,
    reading: bool,
}

struct ReadPicture {
    ctx: egui::Context,
    store: std::sync::Weak<Store>,
    blob: String,
}

struct Held {
    pending: Option<ReadPicture>,
    uri: String,
    /// Not known while the picture is read from the store.
    bytes: Option<usize>,
    /// It couldn't be read.
    failed: bool,
    /// The window pass it was last drawn in.
    pass: u64,
}

/// Each blob's pixel size once its header is read; none where it has none (SVG).
static SIZES: Mutex<Option<HashMap<String, Option<egui::Vec2>>>> = Mutex::new(None);

const KEEP: usize = 256 << 20;
const KEEP_COUNT: usize = 64;
/// Shown in place of a file whose reader stopped on an internal error.
pub const STOPPED: &str = "The viewer stopped on an internal error. Close the file and open it again.";

pub const NO_PREVIEW: &str = "No preview for this kind of file.";
/// Text this large is shown; anything bigger has no preview, as in the web
/// (`TEXT_LIMIT` in Viewer.tsx).
const TEXT_LIMIT: u64 = 512 * 1024;

/// Forgets every decrypted picture (on Lock).
pub fn forget(ctx: &egui::Context) {
    INCLUDED.lock().unwrap_or_else(|p| p.into_inner()).held.clear();
    *SIZES.lock().unwrap_or_else(|p| p.into_inner()) = None;
    ctx.forget_all_images();
}

/// The longest side an SVG is drawn at.
const SVG_SIDE: usize = 4096;

/// Loads the pictures larger than the GPU's texture limit, which would end
/// the app as one texture: drawn smaller, they still take their own size on
/// screen. egui's loader keeps the rest. Installed after egui's image
/// loaders, so it is asked first.
#[derive(Default)]
pub struct Fitted {
    pictures: Arc<Mutex<Shrunk>>,
    /// Each SVG's own size.
    drawings: Mutex<HashMap<String, egui::Vec2>>,
    /// The SVGs drawn at the limit.
    capped: egui::load::DefaultTextureLoader,
}

/// Pictures scaled down to the limit, by URI; none while one is worked on.
type Shrunk = HashMap<(String, egui::TextureOptions), Option<(egui::TextureHandle, egui::Vec2)>>;

impl Fitted {
    fn picture(&self, ctx: &egui::Context, uri: &str, options: egui::TextureOptions, hint: SizeHint, limit: usize) -> TextureLoadResult {
        let key = (uri.to_string(), options);
        let mut pictures = self.pictures.lock().unwrap_or_else(|p| p.into_inner());
        match pictures.get(&key) {
            Some(Some((texture, size))) => {
                return Ok(TexturePoll::Ready { texture: SizedTexture::new(texture.id(), *size) });
            }
            Some(None) => return Ok(TexturePoll::Pending { size: None }),
            None => {}
        }
        let image = match ctx.try_load_image(uri, hint)? {
            ImagePoll::Pending { size } => return Ok(TexturePoll::Pending { size }),
            ImagePoll::Ready { image } => image,
        };
        let [w, h] = image.resolution();
        if w.max(h) <= limit {
            return Err(LoadError::NotSupported);
        }
        pictures.insert(key.clone(), None);
        let (pictures, ctx) = (self.pictures.clone(), ctx.clone());
        std::thread::spawn(move || {
            // Only the side past the limit: a long strip keeps its width sharp.
            let size = [w.min(limit), h.min(limit)];
            let whole = image::ImageBuffer::<image::Rgba<u8>, _>::from_raw(w as u32, h as u32, image.as_raw()).expect("four bytes a pixel");
            let small = image::imageops::resize(&whole, size[0] as u32, size[1] as u32, image::imageops::FilterType::Triangle);
            let texture = ctx.load_texture(&key.0, egui::ColorImage::from_rgba_premultiplied(size, &small), options);
            // Gone when it was forgotten meanwhile.
            if let Some(entry) = pictures.lock().unwrap_or_else(|p| p.into_inner()).get_mut(&key) {
                *entry = Some((texture, image.source_size()));
            }
            ctx.request_repaint();
        });
        Ok(TexturePoll::Pending { size: None })
    }

    fn drawing(&self, ctx: &egui::Context, uri: &str, options: egui::TextureOptions, hint: SizeHint, limit: usize) -> TextureLoadResult {
        let limit = limit.min(SVG_SIDE);
        let mut drawings = self.drawings.lock().unwrap_or_else(|p| p.into_inner());
        let own = match drawings.get(uri) {
            Some(size) => *size,
            None => {
                let BytesPoll::Ready { bytes, .. } = ctx.try_load_bytes(uri)? else { return Err(LoadError::NotSupported) };
                let tiny = SizeHint::Size { width: 16, height: 16, maintain_aspect_ratio: false };
                let size = egui_extras::image::load_svg_bytes_with_size(&bytes, tiny, &Default::default())
                    .map_err(LoadError::Loading)?
                    .source_size();
                drawings.insert(uri.to_string(), size);
                size
            }
        };
        let wanted = match hint {
            SizeHint::Scale(s) => own * s.into_inner(),
            SizeHint::Width(w) => own * (w as f32 / own.x),
            SizeHint::Height(h) => own * (h as f32 / own.y),
            SizeHint::Size { width, height, maintain_aspect_ratio: true } => own * (width as f32 / own.x).min(height as f32 / own.y),
            SizeHint::Size { width, height, .. } => vec2(width as f32, height as f32),
        };
        if wanted.max_elem() <= limit as f32 {
            return Err(LoadError::NotSupported);
        }
        let hint = SizeHint::Size { width: limit as u32, height: limit as u32, maintain_aspect_ratio: true };
        self.capped.load(ctx, uri, options, hint)
    }
}

impl TextureLoader for Fitted {
    fn id(&self) -> &str {
        concat!(module_path!(), "::Fitted")
    }

    fn load(&self, ctx: &egui::Context, uri: &str, options: egui::TextureOptions, hint: SizeHint) -> TextureLoadResult {
        let limit = ctx.input(|i| i.max_texture_side);
        if uri.ends_with(".svg") { self.drawing(ctx, uri, options, hint, limit) } else { self.picture(ctx, uri, options, hint, limit) }
    }

    fn forget(&self, uri: &str) {
        self.pictures.lock().unwrap_or_else(|p| p.into_inner()).retain(|(u, _), _| u != uri);
        self.drawings.lock().unwrap_or_else(|p| p.into_inner()).remove(uri);
        self.capped.forget(uri);
    }

    fn forget_all(&self) {
        self.pictures.lock().unwrap_or_else(|p| p.into_inner()).clear();
        self.drawings.lock().unwrap_or_else(|p| p.into_inner()).clear();
        self.capped.forget_all();
    }

    fn end_pass(&self, pass: u64) {
        self.capped.end_pass(pass);
    }

    fn byte_size(&self) -> usize {
        let pictures = self.pictures.lock().unwrap_or_else(|p| p.into_inner());
        pictures.values().flatten().map(|(t, _)| t.byte_size()).sum::<usize>() + self.capped.byte_size()
    }
}

/// Answers for a picture whose bytes a thread is still reading: egui waits
/// for them as for any picture on its way.
pub struct Sealed;

impl BytesLoader for Sealed {
    fn id(&self) -> &str {
        concat!(module_path!(), "::Sealed")
    }

    fn load(&self, _: &egui::Context, uri: &str) -> BytesLoadResult {
        let pictures = INCLUDED.lock().unwrap_or_else(|p| p.into_inner());
        if pictures.held.iter().any(|h| h.uri == uri && h.bytes.is_none()) {
            return Ok(BytesPoll::Pending { size: None });
        }
        Err(LoadError::NotSupported)
    }

    fn forget(&self, _: &str) {}
    fn forget_all(&self) {}
    fn byte_size(&self) -> usize {
        0
    }
}

/// Estimated memory a picture holds once decoded (CPU RGBA8 + GPU texture copy),
/// read from its header without decoding pixels. Falls back to 8× compressed size.
fn decoded_bytes(bytes: &[u8]) -> usize {
    if let Ok(reader) = image::ImageReader::new(std::io::Cursor::new(bytes)).with_guessed_format()
        && let Ok((w, h)) = reader.into_dimensions()
    {
        let rgba = (w as usize).saturating_mul(h as usize).saturating_mul(4).saturating_mul(2);
        return rgba.max(bytes.len());
    }
    bytes.len().saturating_mul(8)
}

/// A store picture as an egui image, decrypted once by the picture reader
/// (a slow disk doesn't hold the window) and kept in memory under its
/// blob's id (a changed file gets a new one) until newer pictures push it
/// out; none if it can't be read.
pub fn image(ui: &Ui, store: &Arc<Store>, path: &str) -> Option<egui::Image<'static>> {
    let blob = store.state().files.get(path)?.blob.clone();
    let ext = path.rsplit_once('.').map(|(_, e)| e.to_ascii_lowercase()).unwrap_or_default();
    let uri = format!("bytes://store/{blob}.{ext}");
    let pass = ui.ctx().cumulative_pass_nr();
    let mut pictures = INCLUDED.lock().unwrap_or_else(|p| p.into_inner());
    let held = &mut pictures.held;
    if let Some(at) = held.iter().position(|h| h.uri == uri) {
        let mut h = held.remove(at).expect("found");
        h.pass = pass;
        let failed = h.failed;
        held.push_back(h);
        if failed {
            return None;
        }
    } else {
        let pending = Some(ReadPicture { ctx: ui.ctx().clone(), store: Arc::downgrade(store), blob });
        held.push_back(Held { uri: uri.clone(), bytes: None, failed: false, pass, pending });
        if !pictures.reading {
            pictures.reading = true;
            std::thread::spawn(read_pictures);
        }
    }
    Some(egui::Image::new(uri))
}

/// The cache is the queue. Eviction and Lock discard waiting reads. The reader exits when idle,
/// under the same lock as enqueue, so no request can be stranded on the last pass.
fn read_pictures() {
    loop {
        let (uri, job) = {
            let mut pictures = INCLUDED.lock().unwrap_or_else(|p| p.into_inner());
            let Some(next) = pictures.held.iter_mut().rev().find_map(|h| h.pending.take().map(|job| (h.uri.clone(), job))) else {
                pictures.reading = false;
                return;
            };
            next
        };
        let Some(store) = job.store.upgrade() else { continue };
        if store.is_closed() {
            continue;
        }
        let plain = store.vault.read_blob(&job.blob).map(|b| (decoded_bytes(&b), Arc::<[u8]>::from(&b[..])));
        let mut pictures = INCLUDED.lock().unwrap_or_else(|p| p.into_inner());
        let Some(h) = pictures.held.iter_mut().find(|h| h.uri == uri && h.pending.is_none()) else { continue };
        if store.is_closed() {
            continue;
        }
        match plain {
            Ok((size, bytes)) => {
                h.bytes = Some(size);
                job.ctx.include_bytes(uri, bytes);
            }
            Err(_) => (h.bytes, h.failed) = (Some(0), true),
        }
        job.ctx.request_repaint();
    }
}

/// Forgets the pictures past the cap, at the end of every window pass:
/// what the pass drew is known by then, and pictures scrolled or switched
/// away from go even when no other picture is drawn.
pub fn tidy(ctx: &egui::Context) {
    let mut pictures = INCLUDED.lock().unwrap_or_else(|p| p.into_inner());
    for gone in evicted(&mut pictures.held, KEEP, KEEP_COUNT, ctx.cumulative_pass_nr()) {
        ctx.forget_image(&gone);
    }
}

/// A store picture's pixel size, upright, from its header alone.
fn picture_size(store: &Store, path: &str) -> Option<egui::Vec2> {
    let size = |[w, h]: [u32; 2]| vec2(w as f32, h as f32);
    let blob = {
        let state = store.state();
        let entry = state.files.get(path)?;
        if let Some(pixels) = entry.pixels {
            return Some(size(pixels));
        }
        entry.blob.clone()
    };
    let mut sizes = SIZES.lock().unwrap_or_else(|p| p.into_inner());
    *sizes.get_or_insert_default().entry(blob).or_insert_with(|| {
        let file = std::io::BufReader::new(super::media::StoreReader::open(store, path).ok()?);
        crate::state::picture_dimensions(file).map(size)
    })
}

/// The space `inline` gives a store picture in `available`; none if it
/// can't be read, nothing while one without a readable header still loads.
pub fn inline_size(
    ui: &Ui,
    store: &Arc<Store>,
    path: &str,
    available: egui::Vec2,
    style: impl Fn(egui::Image<'static>) -> egui::Image<'static>,
) -> Option<egui::Vec2> {
    match picture_size(store, path) {
        Some(size) => Some(style(egui::Image::new("")).calc_size(available, Some(size))),
        None => Some(style(image(ui, store, path)?).load_and_calc_size(ui, available).unwrap_or_default()),
    }
}

/// A store picture in the flow of a chat or a document, sized and styled by
/// `style`; none if it can't be read. Out of sight it takes its space
/// without being decoded: a conversation opened or a window resized lays
/// out its whole history at once.
pub fn inline(
    ui: &mut Ui,
    store: &Arc<Store>,
    path: &str,
    style: impl Fn(egui::Image<'static>) -> egui::Image<'static>,
) -> Option<egui::Response> {
    let Some(size) = picture_size(store, path) else {
        return image(ui, store, path).map(|img| ui.add(style(img).sense(egui::Sense::click())));
    };
    let shown = style(egui::Image::new("")).calc_size(ui.available_size(), Some(size));
    let (rect, r) = ui.allocate_exact_size(shown, egui::Sense::click());
    r.widget_info(|| egui::WidgetInfo::new(egui::Role::Image));
    if ui.is_rect_visible(rect) {
        style(image(ui, store, path)?).paint_at(ui, rect);
    }
    Some(r)
}

/// Drops the least recently drawn pictures past `keep` bytes or `keep_count`
/// entries; their URIs. One drawn in `pass`, the pass now ending, is on
/// screen and stays, whatever its size: dropped, the next pass would
/// decrypt and decode it again, and drop another for it, without end.
fn evicted(held: &mut VecDeque<Held>, keep: usize, keep_count: usize, pass: u64) -> Vec<String> {
    let mut total: usize = held.iter().filter_map(|h| h.bytes).sum();
    let mut out = Vec::new();
    while (total > keep || held.len() > keep_count)
        && let Some(h) = held.pop_front_if(|h| h.pass < pass)
    {
        total -= h.bytes.unwrap_or(0);
        out.push(h.uri);
    }
    out
}

#[derive(Clone, Copy, PartialEq, Debug)]
pub enum Kind {
    Text,
    Markdown,
    Pdf,
    Html,
    Clip,
    Sound,
    Picture,
    Svg,
}

pub fn kind(path: &str) -> Kind {
    let ext = path.rsplit_once('.').map(|(_, e)| e.to_ascii_lowercase()).unwrap_or_default();
    match ext.as_str() {
        "png" | "jpg" | "jpeg" | "webp" | "gif" => Kind::Picture,
        "svg" => Kind::Svg,
        "md" | "markdown" => Kind::Markdown,
        "pdf" => Kind::Pdf,
        "html" | "htm" => Kind::Html,
        "mp4" | "m4v" | "mov" => Kind::Clip,
        "mp3" | "m4a" | "aac" | "flac" | "ogg" | "oga" | "wav" => Kind::Sound,
        _ => Kind::Text,
    }
}

/// The syntax name `syntect` knows a file by.
fn language(path: &str) -> &str {
    path.rsplit_once('.').map(|(_, e)| e).unwrap_or("txt")
}

pub struct Viewer {
    pub path: String,
    /// The version of the file that is loaded below.
    blob: String,
    /// A menu was open as the last frame ended, so Escape is its.
    menu: bool,
    /// A text field had the focus as the last frame ended: egui takes it on
    /// Escape before this frame runs.
    typing: bool,
    pub source: bool,
    pub actual: bool,
    pub text: Option<Result<String, String>>,
    pub find: String,
    pub finding: bool,
    pub pdf: Option<super::pdf::Doc>,
    pub html: Option<super::html::Page>,
    pub player: Option<super::media::Player>,
}

pub fn open(s: &mut Session, path: &str) {
    s.files.notice = None;
    s.viewer = Some(Viewer {
        path: path.to_string(),
        blob: String::new(),
        menu: false,
        typing: false,
        source: false,
        actual: false,
        text: None,
        find: String::new(),
        finding: false,
        pdf: None,
        html: None,
        player: None,
    });
}

/// The pictures beside this one (same folder), for Previous and Next.
fn siblings(store: &Store, path: &str) -> Vec<String> {
    let folder = path.rsplit_once('/').map(|(f, _)| f).unwrap_or("");
    store
        .list(folder)
        .into_iter()
        .map(|(p, _)| p)
        .filter(|p| p.rsplit_once('/').map(|(f, _)| f).unwrap_or("") == folder && kind(p) == Kind::Picture)
        .collect()
}

pub fn ui(s: &mut Session, ui: &mut Ui) {
    let c = w::p(ui);
    let store = s.store.clone();
    let Some(v) = s.viewer.as_mut() else { return };
    let path = v.path.clone();
    let entry = store.state().files.get(&path).cloned();
    let Some(entry) = entry else {
        s.viewer = None;
        return;
    };
    if v.blob != entry.blob {
        // Written again since it was read, by the agent or a tool.
        (v.text, v.pdf, v.html, v.player) = (None, None, None, None);
        v.blob = entry.blob.clone();
    }
    let k = kind(&path);
    let small = entry.size <= TEXT_LIMIT;
    let pics = if k == Kind::Picture { siblings(&store, &path) } else { vec![] };
    let at = pics.iter().position(|p| *p == path);
    let mut close = false;
    let mut go: Option<String> = None;
    let mut export = false;
    let mut menu: Option<&str> = None;
    // Escape closes the innermost open surface (docs/ux.md §3): a dialog, a menu
    // or a field first, then Find, then the viewer.
    let mut escape = ui.input(|i| i.key_pressed(egui::Key::Escape)) && !v.menu && ui.ctx().memory(|m| m.top_modal_layer().is_none());

    // Header: path, facts, then the actions.
    egui::Frame::new().inner_margin(egui::Margin::symmetric(24, 10)).show(ui, |ui| {
        ui.horizontal(|ui| {
            ui.vertical(|ui| {
                ui.label(w::mono(ui, &path));
                let mut facts = vec![
                    match k {
                        Kind::Picture | Kind::Svg => "Image".to_string(),
                        Kind::Markdown => "Markdown".into(),
                        Kind::Pdf => "PDF".into(),
                        Kind::Html => "HTML".into(),
                        Kind::Clip => "Clip".into(),
                        Kind::Sound => "Sound".into(),
                        Kind::Text => "Text".into(),
                    },
                    w::bytes(entry.size),
                    w::when(entry.modified),
                ];
                if k == Kind::Picture {
                    // Pixel size, as the web viewer shows it ("1536×1024").
                    if let Some(img) = image(ui, &store, &path)
                        && let Ok(egui::load::TexturePoll::Ready { texture }) =
                            img.load_for_size(ui.ctx(), egui::Vec2::splat(f32::INFINITY))
                    {
                        facts.insert(1, format!("{}×{}", texture.size.x as u32, texture.size.y as u32));
                    }
                }
                if let Some(Some(Ok(f))) = v.player.as_ref().map(|p| &p.facts) {
                    // As the web: pixels and format, then the length.
                    let format = path.rsplit_once('.').map(|(_, e)| e.to_ascii_uppercase()).unwrap_or_default();
                    let mut at = 1;
                    if let Some((w, h)) = f.size {
                        facts.insert(at, format!("{w}×{h} {format}"));
                        at += 1;
                    }
                    facts.insert(at, super::media::clock(f.duration));
                }
                if let Some(n) = v.pdf.as_ref().and_then(|d| d.count()) {
                    let at = v.pdf.as_ref().map_or(0, |d| d.at);
                    facts.insert(1, if n == 1 { "1 page".into() } else { format!("Page {} of {n}", at + 1) });
                }
                if let (Some(i), n) = (at, pics.len())
                    && n > 1
                {
                    facts.push(format!("Image {} of {n}", i + 1));
                }
                ui.label(w::muted_facts(ui, &facts.join(" · "), theme::META));
                // How an export, or a rename or delete from ⋯, went.
                if let Some(n) = &s.files.notice {
                    ui.label(w::muted(ui, n));
                }
            });
            ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                if w::icon_button(ui, "close", "Close").clicked() {
                    close = true;
                }
                // File actions, as the web viewer's ⋯.
                let more = w::icon_button(ui, "more", crate::shared::files("actions"));
                egui::Popup::menu(&more).show(|ui| {
                    if ui.button(crate::shared::files("copyPath")).clicked() {
                        menu = Some("copy");
                    }
                    ui.separator();
                    if ui.button("Rename…").clicked() {
                        menu = Some("rename");
                    }
                    if ui.button(RichText::new("Delete…").color(c.danger)).clicked() {
                        menu = Some("delete");
                    }
                });
                if w::secondary(ui, Some("download"), "Export…", true).on_hover_text("Plain copy into the app's folder").clicked() {
                    export = true;
                }
                if matches!(k, Kind::Text | Kind::Markdown | Kind::Html)
                    && small
                    && w::secondary(ui, Some("copy"), "Copy", true).clicked()
                    && let Some(Ok(t)) = &v.text
                {
                    ui.ctx().copy_text(t.clone());
                }
                if matches!(k, Kind::Picture | Kind::Svg | Kind::Pdf | Kind::Clip) {
                    let mut on = v.actual;
                    if ui
                        .toggle_value(&mut on, RichText::new("Actual size").size(theme::META))
                        .on_hover_text("Own pixels, scroll to pan")
                        .changed()
                    {
                        v.actual = on;
                    }
                }
                if matches!(k, Kind::Markdown | Kind::Svg | Kind::Html)
                    && small
                    && let Some(i) = w::segmented(ui, &["Preview", "Source"], usize::from(v.source))
                {
                    v.source = i == 1;
                }
            });
        });
    });
    ui.separator();

    if matches!(k, Kind::Text | Kind::Markdown | Kind::Html | Kind::Svg) && (k != Kind::Svg || v.source) && v.text.is_none() {
        v.text = Some(if !small {
            Err(NO_PREVIEW.to_string())
        } else {
            match store.read_file(&path) {
                Ok(b) => String::from_utf8(b.to_vec()).map_err(|_| NO_PREVIEW.to_string()),
                Err(e) => Err(e.to_string()),
            }
        });
    }

    if matches!(k, Kind::Clip | Kind::Sound) && v.player.is_none() {
        v.player = Some(super::media::Player::open(ui.ctx(), &s.rt, store.clone(), &path));
    }
    if k == Kind::Pdf && v.pdf.is_none() {
        v.pdf = Some(super::pdf::Doc::open(ui.ctx(), store.clone(), &path));
    }

    if k == Kind::Html && !v.source && v.html.is_none() {
        v.html = Some(super::html::Page::open(ui.ctx(), store.clone(), &path));
    }
    if let Some(p) = v.html.as_mut().and_then(|h| h.follow.take())
        && store.state().files.contains_key(&p)
    {
        go = Some(p);
    }

    let room = ui.available_size();
    match (k, v.source) {
        (Kind::Clip | Kind::Sound, _) => {
            if let Some(p) = v.player.as_mut() {
                super::media::ui(ui, &c, p, v.actual);
            }
        }
        (Kind::Html, false) => {
            if let Some(h) = v.html.as_mut() {
                ui.add_space(6.0);
                ui.horizontal(|ui| {
                    ui.add_space(16.0);
                    ui.label(w::muted(ui, "Preview without scripts; some layouts differ."));
                });
                ui.add_space(6.0);
                super::html::ui(ui, &c, h);
            }
        }
        (Kind::Pdf, _) => {
            if let Some(d) = v.pdf.as_mut() {
                super::pdf::ui(ui, &c, d, v.actual);
            }
        }
        (Kind::Picture, _) | (Kind::Svg, false) => {
            if let Some(img) = image(ui, &store, &path) {
                // The picture between two 56 px margins; Previous and Next at
                // mid-height on its two sides, as the web's viewer has them.
                let area = egui::Rect::from_min_size(ui.cursor().min, vec2(ui.available_width(), room.y - 8.0));
                ui.allocate_rect(area, egui::Sense::hover());
                let inner = area.shrink2(vec2(56.0, 0.0));
                let stepping = pics.len() > 1 && at.is_some();
                if stepping {
                    let mid = area.center().y;
                    let first = at.is_some_and(|i| i == 0);
                    let last = at.is_some_and(|i| i + 1 >= pics.len());
                    let b = egui::Rect::from_center_size(egui::pos2(area.left() + 28.0, mid), vec2(36.0, 36.0));
                    let prev =
                        ui.put(b, |ui: &mut Ui| ui.add_enabled_ui(!first, |ui| w::icon_button(ui, "back", "Previous image (Left)")).inner);
                    let b = egui::Rect::from_center_size(egui::pos2(area.right() - 28.0, mid), vec2(36.0, 36.0));
                    let next =
                        ui.put(b, |ui: &mut Ui| ui.add_enabled_ui(!last, |ui| w::icon_button(ui, "right", "Next image (Right)")).inner);
                    // Only a text field holds the arrows; a focused button (Previous, Next) doesn't.
                    let typing = ui.ctx().text_edit_focused();
                    if !first && (prev.clicked() || !typing && ui.input(|i| i.key_pressed(egui::Key::ArrowLeft))) {
                        go = at.map(|i| pics[i - 1].clone());
                    }
                    if !last && (next.clicked() || !typing && ui.input(|i| i.key_pressed(egui::Key::ArrowRight))) {
                        go = at.map(|i| pics[i + 1].clone());
                    }
                }
                let side = inner.width();
                ui.scope_builder(egui::UiBuilder::new().max_rect(inner), |ui| {
                    if v.actual {
                        ScrollArea::both().auto_shrink([false, false]).show(ui, |ui| {
                            // Centred while smaller than the room, scrolled when larger.
                            let room = ui.available_size();
                            let size = match img.load_for_size(ui.ctx(), egui::Vec2::splat(f32::INFINITY)) {
                                Ok(egui::load::TexturePoll::Ready { texture }) => texture.size,
                                _ => egui::Vec2::ZERO,
                            };
                            ui.add_space(((room.y - size.y) / 2.0).max(0.0));
                            ui.horizontal(|ui| {
                                ui.add_space(((room.x - size.x) / 2.0).max(0.0));
                                ui.add(img.fit_to_original_size(1.0));
                            });
                        });
                    } else {
                        ui.centered_and_justified(|ui| {
                            // Fitted, never enlarged; a click on a picture larger than its room shows its own pixels.
                            let r = ui.add(img.max_size(vec2(side, inner.height())).fit_to_original_size(1.0).sense(egui::Sense::click()));
                            if r.clicked() {
                                v.actual = true;
                            }
                        });
                    }
                });
            } else {
                ui.label(w::muted(ui, NO_PREVIEW));
            }
        }
        (Kind::Markdown, false) if matches!(v.text, Some(Ok(_))) => {
            if let Some(Ok(t)) = &v.text {
                let t = t.clone();
                ScrollArea::vertical().auto_shrink([false, false]).show(ui, |ui| {
                    let width = ui.available_width().min(760.0);
                    ui.horizontal(|ui| {
                        ui.add_space(((ui.available_width() - width) / 2.0).max(16.0));
                        ui.vertical(|ui| {
                            ui.set_width(width - 32.0);
                            ui.add_space(16.0);
                            // A store picture shows inline; nothing is fetched.
                            if let Some(p) = super::markdown::show(ui, &c, &t, theme::CHAT, Some((&store, path.as_str())))
                                .and_then(|h| super::html::resolve(&path, &h))
                                && store.state().files.contains_key(&p)
                            {
                                go = Some(p);
                            }
                        });
                    });
                });
            }
        }
        _ => {
            if ui.input(|i| i.modifiers.command && i.key_pressed(egui::Key::F)) {
                v.finding = true;
            }
            if v.finding {
                ui.horizontal(|ui| {
                    ui.add_space(24.0);
                    let r = w::field(ui, &mut v.find, "Find", false, 260.0);
                    let leave = escape && (r.lost_focus() || !v.typing);
                    if !leave {
                        w::autofocus(ui, &r);
                    }
                    escape &= !leave;
                    if w::icon_button_sm(ui, "close", "Close find").clicked() || leave {
                        v.finding = false;
                        v.find.clear();
                    }
                });
            }
            match &v.text {
                Some(Ok(t)) => text_view(ui, &c, t, language(&path), &v.find),
                Some(Err(e)) => {
                    ui.add_space(24.0);
                    ui.vertical_centered(|ui| {
                        ui.label(w::muted(ui, e.clone()));
                    });
                }
                None => {}
            }
        }
    }

    close |= escape && !v.typing;

    if export {
        super::files::export_all(s, vec![path.clone()]);
    }
    match menu {
        Some("copy") => s.copy_text = Some(path.clone()),
        Some("rename") => s.files.rename = Some((path.clone(), path.rsplit('/').next().unwrap_or(&path).to_string())),
        Some("delete") => s.files.delete = vec![path.clone()],
        _ => {}
    }
    super::files::dialogs(s, ui);
    // A renamed file stays open under its new name; a deleted one closes next frame.
    if let Some((from, to)) = s.files.renamed.take()
        && from == path
        && let Some(v) = s.viewer.as_mut()
    {
        v.path = to;
    }
    if let Some(n) = go {
        open(s, &n);
    } else if close {
        s.viewer = None;
    }
    if let Some(v) = s.viewer.as_mut() {
        v.menu = egui::Popup::is_any_open(ui.ctx());
        v.typing = ui.ctx().text_edit_focused();
    }
}

/// The web's code colors (`--hl-*` in app.css) on egui's highlighter.
pub(crate) fn code_theme(ui: &Ui, c: &crate::theme::Palette) -> egui_extras::syntax_highlighting::CodeTheme {
    use egui_extras::syntax_highlighting::{CodeTheme, TokenType};
    let mut t = CodeTheme::from_style(ui.style());
    let [kw, string, comment, _number, function] = c.hl;
    for (k, color) in [
        (TokenType::Keyword, kw),
        (TokenType::StringLiteral, string),
        (TokenType::Comment, comment),
        (TokenType::Function, function),
        (TokenType::Literal, c.fg),
        (TokenType::Punctuation, c.fg),
        (TokenType::Whitespace, c.fg),
    ] {
        let f = t.format_mut(k);
        f.color = color;
        f.font_id = egui::FontId::monospace(theme::META);
    }
    t.format_mut(TokenType::Comment).italics = true;
    t
}

fn text_view(ui: &mut Ui, c: &crate::theme::Palette, text: &str, lang: &str, find: &str) {
    let theme = code_theme(ui, c);
    let lines = text.lines().count().max(1);
    let digits = lines.to_string().len();
    ScrollArea::both().auto_shrink([false, false]).show(ui, |ui| {
        ui.horizontal_top(|ui| {
            ui.add_space(16.0);
            let numbers: String = (1..=lines).map(|n| format!("{n:>digits$}\n")).collect();
            ui.label(RichText::new(numbers).family(egui::FontFamily::Monospace).size(theme::META).color(c.muted));
            ui.add_space(12.0);
            if !find.is_empty() {
                // Lines that match, marked; the rest plain.
                let mut job = egui::text::LayoutJob::default();
                let font = egui::FontId::monospace(theme::META);
                for line in text.lines() {
                    let hit = line.contains(find);
                    job.append(
                        &format!("{line}\n"),
                        0.0,
                        egui::TextFormat {
                            font_id: font.clone(),
                            color: c.fg,
                            background: if hit { c.selected } else { egui::Color32::TRANSPARENT },
                            ..Default::default()
                        },
                    );
                }
                ui.add(egui::Label::new(job).selectable(true));
            } else {
                egui_extras::syntax_highlighting::code_view_ui(ui, &theme, text, lang);
            }
        });
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn kinds_by_extension() {
        assert_eq!(kind("images/a.PNG"), Kind::Picture);
        assert_eq!(kind("notes.md"), Kind::Markdown);
        assert_eq!(kind("x.svg"), Kind::Svg);
        assert_eq!(kind("src/lib.rs"), Kind::Text);
    }
}

#[cfg(test)]
mod cache_tests {
    use super::*;

    /// A long strip past the GPU's limit (2048 in a test's context) shows
    /// at its own size from a texture within the limit; so does an SVG.
    #[test]
    fn a_picture_past_the_texture_limit_is_drawn_smaller() {
        let ctx = egui::Context::default();
        egui_extras::install_image_loaders(&ctx);
        ctx.add_texture_loader(Arc::new(Fitted::default()));
        let mut strip = Vec::new();
        image::RgbaImage::new(80, 5000).write_to(&mut std::io::Cursor::new(&mut strip), image::ImageFormat::Png).unwrap();
        ctx.include_bytes("bytes://strip.png", strip);
        let svg = r#"<svg xmlns="http://www.w3.org/2000/svg" width="9000" height="90"><rect width="9000" height="90"/></svg>"#;
        ctx.include_bytes("bytes://wide.svg", svg.as_bytes().to_vec());
        for (uri, own, texture) in
            [("bytes://strip.png", vec2(80.0, 5000.0), [80, 2048]), ("bytes://wide.svg", vec2(9000.0, 90.0), [2048, 20])]
        {
            let end = std::time::Instant::now() + std::time::Duration::from_secs(20);
            let ready = loop {
                match egui::Image::new(uri).load_for_size(&ctx, egui::Vec2::splat(f32::INFINITY)).unwrap() {
                    TexturePoll::Ready { texture } => break texture,
                    TexturePoll::Pending { .. } => assert!(std::time::Instant::now() < end, "{uri} never loaded"),
                }
                std::thread::sleep(std::time::Duration::from_millis(5));
            };
            assert_eq!(ready.size, own);
            assert_eq!(ctx.tex_manager().read().meta(ready.id).unwrap().resolution, texture);
        }
    }

    fn held(list: &[(&str, usize, u64)]) -> VecDeque<Held> {
        list.iter().map(|&(uri, bytes, pass)| Held { pending: None, uri: uri.into(), bytes: Some(bytes), failed: false, pass }).collect()
    }

    #[test]
    fn the_least_recently_drawn_pictures_go_first() {
        let mut h = held(&[("a", 100, 1), ("b", 100, 2), ("c", 100, 9)]);
        assert_eq!(evicted(&mut h, 250, 64, 9), ["a"]);
        assert_eq!(evicted(&mut h, 50, 64, 9), ["b"], "the one on screen stays");
        assert_eq!(h.len(), 1);
    }

    /// More on screen than the cap holds: every one stays, so none is decoded again each pass.
    #[test]
    fn pictures_on_screen_are_never_dropped() {
        let mut h = held(&[("a", 100, 9), ("b", 100, 9), ("c", 100, 9)]);
        assert!(evicted(&mut h, 50, 1, 9).is_empty());
        // Scrolled away: they go once a later pass draws without them.
        h[2].pass = 10;
        assert_eq!(evicted(&mut h, 50, 1, 10), ["a", "b"]);
    }

    #[test]
    fn picture_cache_counts_decoded_size_and_entry_count() {
        // A solid 512x512 PNG compresses to ~1 KiB on disk but decodes to 512*512*4*2 = 2 MiB (CPU RGBA + GPU texture).
        let img = image::RgbaImage::new(512, 512);
        let mut png = Vec::new();
        img.write_to(&mut std::io::Cursor::new(&mut png), image::ImageFormat::Png).unwrap();
        assert!(png.len() < 64 * 1024);
        assert_eq!(decoded_bytes(&png), 512 * 512 * 4 * 2);

        let mut h = held(&[("a", 10, 1), ("b", 10, 1), ("c", 10, 1)]);
        assert_eq!(evicted(&mut h, 1000, 2, 9), ["a"]);
        assert_eq!(h.len(), 2);
    }

    /// Laying out a whole history decodes only the pictures in sight; the
    /// rest take the same space.
    #[test]
    fn pictures_out_of_sight_take_their_space_undecoded() {
        let dir = tempfile::tempdir().unwrap();
        let vault = crate::store::Vault::create(crate::store::Vault::folder(dir.path()).unwrap(), "abc").unwrap();
        let store = Arc::new(Store::open(vault).unwrap());
        let paths: Vec<String> = (0..20).map(|i| format!("uploads/{i}.png")).collect();
        let mut png = Vec::new();
        image::RgbaImage::new(400, 800).write_to(&mut std::io::Cursor::new(&mut png), image::ImageFormat::Png).unwrap();
        for p in &paths {
            store.write_file(p, &png).unwrap();
            assert_eq!(store.state().files[p].pixels, Some([400, 800]));
        }
        let ctx = egui::Context::default();
        egui_extras::install_image_loaders(&ctx);
        let mut heights = Vec::new();
        let input =
            egui::RawInput { screen_rect: Some(egui::Rect::from_min_size(egui::Pos2::ZERO, vec2(600.0, 500.0))), ..Default::default() };
        let mut out = ctx.run_ui(input, |ui| {
            ScrollArea::vertical().show(ui, |ui| {
                for p in &paths {
                    let top = ui.cursor().top();
                    inline(ui, &store, p, |i| i.fit_to_original_size(1.0).max_size(vec2(400.0, 200.0))).unwrap();
                    heights.push(ui.cursor().top() - top);
                }
            });
        });
        out.textures_delta.clear();
        assert!(heights.iter().all(|h| (200.0..220.0).contains(h)), "{heights:?}");
        let pictures = INCLUDED.lock().unwrap();
        let shown = |p: &String| pictures.held.iter().any(|h| h.uri.contains(&store.state().files[p].blob));
        assert!(shown(&paths[0]) && paths.iter().filter(|p| shown(p)).count() <= 3);
    }

    /// Escape goes to the innermost open thing (a menu, then Find, then the
    /// file), and a file written again while open shows its new text.
    #[test]
    fn escape_closes_the_innermost_and_a_changed_file_is_read_again() {
        use egui::{Event, Key, Modifiers, Popup};
        let rt = tokio::runtime::Runtime::new().unwrap();
        let (_dir, mut s, _waker, _rx) = crate::ui::tests::session(&rt);
        s.store.write_file("a.txt", b"first version").unwrap();
        open(&mut s, "a.txt");
        let ctx = egui::Context::default();
        theme::install(&ctx);
        egui_extras::install_image_loaders(&ctx);
        let frame = |s: &mut Session, key: Option<(Key, Modifiers)>, menu: bool| {
            let mut input = egui::RawInput::default();
            if let Some((key, modifiers)) = key {
                input.events.push(Event::ModifiersChanged(modifiers));
                input.events.push(Event::Key { key, physical_key: None, pressed: true, repeat: false, modifiers });
            }
            ctx.run_ui(input, |root| {
                let b = root.button("menu");
                if menu {
                    Popup::open_id(root.ctx(), Popup::default_response_id(&b));
                }
                Popup::menu(&b).show(|ui| ui.label("item"));
                ui(s, root);
            })
            .textures_delta
            .clear();
        };
        let escape = Some((Key::Escape, Modifiers::NONE));
        frame(&mut s, None, false);
        frame(&mut s, Some((Key::F, Modifiers::COMMAND)), false);
        frame(&mut s, None, false);
        assert!(s.viewer.as_ref().unwrap().finding);
        frame(&mut s, None, true);
        frame(&mut s, escape, false);
        assert!(s.viewer.as_ref().is_some_and(|v| v.finding), "the menu took it");
        frame(&mut s, None, false);
        frame(&mut s, escape, false);
        assert!(s.viewer.as_ref().is_some_and(|v| !v.finding), "Find took it");

        s.store.write_file("a.txt", b"second version").unwrap();
        frame(&mut s, None, false);
        assert_eq!(s.viewer.as_ref().unwrap().text, Some(Ok("second version".into())));
        frame(&mut s, escape, false);
        assert!(s.viewer.is_none());
    }
}
