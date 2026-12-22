//! HTML previews through Blitz: html5ever parses, Stylo styles, Taffy lays
//! out, Parley sets text and vello_cpu paints into a bitmap. No JavaScript
//! (Blitz has none) and no network: the only resources a page gets are files
//! in the store, beside it, resolved under `file:///store/`. One worker
//! thread per open page holds the document; the page is painted in bands as
//! they scroll into view, like PDF pages.

use std::collections::{HashMap, HashSet};
use std::sync::Arc;
use std::sync::mpsc::{Receiver, Sender, channel};

use anyrender::ImageRenderer;
use anyrender_vello_cpu::VelloCpuImageRenderer;
use blitz_dom::{DocumentConfig, FontContext};
use blitz_html::HtmlDocument;
use blitz_traits::net::{NetHandler, NetProvider, Request};
use blitz_traits::shell::{ColorScheme, Viewport};
use egui::{ColorImage, TextureHandle, TextureOptions, Ui, vec2};
use parley::fontique::{Blob, GenericFamily};

use crate::state::Store;

/// Logical pixels per painted band.
const BAND: f32 = 1024.0;
const KEEP: usize = 8;
/// Pages taller than this are cut off (a runaway layout).
const MAX_HEIGHT: f32 = 200_000.0;
const ROOT: &str = "file:///store/";

enum Ask {
    Layout(u32, f32),
    Band(usize, f32),
    Hit(f32, f32),
}

enum Answer {
    Height(Laid, f32),
    Band(usize, Laid, ColorImage),
    Link(String),
    Failed(String),
}

/// What a layout is for: the page's width and the screen's scale.
type Laid = (u32, f32);

pub struct Page {
    ask: Sender<Ask>,
    answers: Receiver<Answer>,
    /// The layout shown, and the page's height at it.
    laid: Option<(Laid, f32)>,
    asked_layout: Option<Laid>,
    /// The layout's painted bands, and those asked for.
    bands: HashMap<usize, TextureHandle>,
    asked: HashSet<usize>,
    /// A store file a clicked link points to.
    pub follow: Option<String>,
    /// Why the page can't be shown.
    failed: Option<String>,
}

impl Page {
    /// Reads and lays out the file at `path` on its own thread.
    pub fn open(ctx: &egui::Context, store: Arc<Store>, path: &str) -> Page {
        let (ask, asks) = channel();
        let (answer, answers) = channel();
        let ctx = ctx.clone();
        let path = path.to_string();
        std::thread::spawn(move || match store.read_file(&path).map(|b| String::from_utf8(b.to_vec())) {
            Ok(Ok(html)) => worker(html, format!("{ROOT}{path}"), store, asks, answer, ctx),
            unread => {
                let why = unread.map_or_else(|e| e.to_string(), |_| super::viewer::NO_PREVIEW.into());
                let _ = answer.send(Answer::Failed(why));
                ctx.request_repaint();
            }
        });
        Page { ask, answers, laid: None, asked_layout: None, bands: HashMap::new(), asked: HashSet::new(), follow: None, failed: None }
    }

    fn receive(&mut self, ctx: &egui::Context) {
        loop {
            let a = match self.answers.try_recv() {
                Ok(a) => a,
                // The reader ends only with its page: it failed.
                Err(std::sync::mpsc::TryRecvError::Disconnected) => {
                    self.failed.get_or_insert_with(|| super::viewer::STOPPED.into());
                    break;
                }
                Err(_) => break,
            };
            match a {
                Answer::Height(at, h) => {
                    if self.laid.is_some_and(|(had, _)| had != at) {
                        self.bands.clear();
                        self.asked.clear();
                    }
                    self.laid = Some((at, h));
                }
                Answer::Band(i, at, img) => {
                    if self.laid.is_some_and(|(now, _)| now == at) {
                        let tex = ctx.load_texture(format!("html-band-{i}"), img, TextureOptions::LINEAR);
                        self.bands.insert(i, tex);
                    }
                }
                Answer::Failed(e) => self.failed = Some(e),
                Answer::Link(p) => {
                    // The viewer opens it on the next frame.
                    self.follow = Some(p);
                    ctx.request_repaint();
                }
            }
        }
    }
}

/// Serves `file:///store/…` from the store; refuses everything else.
struct StoreNet {
    store: Arc<Store>,
}

impl NetProvider for StoreNet {
    fn fetch(&self, _doc: usize, request: Request, handler: Box<dyn NetHandler>) {
        let url = request.url.to_string();
        match store_path(&request.url).and_then(|p| self.store.read_file(&p).ok()) {
            Some(bytes) => handler.bytes(url, bytes::Bytes::from(bytes.to_vec())),
            None => handler.error(url, "not in the store".into()),
        }
    }
}

/// The store file a link in the file at `from` leads to, if any.
pub fn resolve(from: &str, href: &str) -> Option<String> {
    let base = url::Url::parse(ROOT).ok()?.join(from).ok()?;
    store_path(&base.join(href).ok()?)
}

/// The store path a `file:///store/…` URL names.
fn store_path(url: &url::Url) -> Option<String> {
    let s = url.as_str().strip_prefix(ROOT)?;
    let s = s.split(['?', '#']).next()?;
    let p = percent_decode(s)?;
    (!p.is_empty() && !p.split('/').any(|c| c == ".." || c.is_empty())).then_some(p)
}

fn percent_decode(s: &str) -> Option<String> {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%' {
            let h = std::str::from_utf8(b.get(i + 1..i + 3)?).ok()?;
            out.push(u8::from_str_radix(h, 16).ok()?);
            i += 3;
        } else {
            out.push(b[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}

/// Plex as the page's sans-serif and monospace (serif too: the client
/// has no serif face), then the system's CJK font for what Plex lacks.
fn fonts() -> FontContext {
    let mut f = FontContext::new();
    let mut family = |bytes: Vec<u8>| f.collection.register_fonts(Blob::new(Arc::new(bytes)), None).first().map(|(id, _)| *id);
    let sans = family(crate::theme::PLEX_SANS.to_vec());
    let _bold = family(crate::theme::PLEX_SANS_SEMIBOLD.to_vec());
    let mono = family(crate::theme::PLEX_MONO.to_vec());
    let cjk = crate::theme::cjk_font().and_then(|b| family(b.to_vec()));
    for (generic, first) in
        [(GenericFamily::SansSerif, sans), (GenericFamily::Serif, sans), (GenericFamily::SystemUi, sans), (GenericFamily::Monospace, mono)]
    {
        f.collection.set_generic_families(generic, first.into_iter().chain(cjk));
    }
    f
}

fn worker(html: String, base: String, store: Arc<Store>, asks: Receiver<Ask>, answer: Sender<Answer>, ctx: egui::Context) {
    let config = DocumentConfig {
        base_url: Some(base),
        net_provider: Some(Arc::new(StoreNet { store })),
        font_ctx: Some(fonts()),
        ..Default::default()
    };
    let mut doc = HtmlDocument::from_html(&html, config);
    drop(html);
    let mut scale = 1.0;
    let mut width = 0;
    let mut height = 0.0;
    while let Ok(a) = asks.recv() {
        match a {
            Ask::Layout(w, s) => {
                width = w;
                scale = s;
                doc.set_viewport(Viewport::new((w as f32 * s) as u32, (BAND * s) as u32, s, ColorScheme::Light));
                doc.handle_messages();
                doc.resolve_at_time_origin();
                let root = doc.root_element().final_layout().size;
                height = root.height.clamp(1.0, MAX_HEIGHT);
                if answer.send(Answer::Height((w, s), height)).is_err() {
                    return;
                }
            }
            Ask::Band(i, s) if width > 0 => {
                if (s - scale).abs() > f32::EPSILON {
                    continue;
                }
                doc.handle_messages();
                doc.resolve_at_time_origin();
                let top = i as f32 * BAND;
                let h = (height - top).clamp(1.0, BAND);
                let (pw, ph) = (((width as f32) * s).ceil() as u32, (h * s).ceil() as u32);
                let mut renderer = VelloCpuImageRenderer::new(pw, ph);
                let mut buf = Vec::with_capacity((pw * ph * 4) as usize);
                renderer
                    .render_to_vec(|scene| blitz_paint::paint_scene(scene, &mut doc, f64::from(s), pw, ph, 0, (top * s) as u32), &mut buf);
                // On white, as a browser shows a page with no background.
                for px in buf.as_chunks_mut::<4>().0 {
                    let a = u32::from(px[3]);
                    for c in &mut px[..3] {
                        *c = (u32::from(*c) + (255 - a)) as u8;
                    }
                    px[3] = 255;
                }
                let img = ColorImage::from_rgba_premultiplied([pw as usize, ph as usize], &buf);
                if answer.send(Answer::Band(i, (width, s), img)).is_err() {
                    return;
                }
            }
            Ask::Hit(x, y) => {
                if let Some(p) = link_at(&doc, x, y) {
                    let _ = answer.send(Answer::Link(p));
                }
            }
            Ask::Band(..) => {}
        }
        ctx.request_repaint();
    }
}

/// The store file a link at this point of the page leads to, if any.
fn link_at(doc: &HtmlDocument, x: f32, y: f32) -> Option<String> {
    let hit = doc.hit(x, y)?;
    let mut id = Some(hit.node_id);
    while let Some(n) = id.and_then(|i| doc.get_node(i)) {
        if let Some(el) = n.element_data()
            && &*el.name.local == "a"
            && let Some(href) = el.attr(blitz_dom::local_name!("href"))
        {
            let base = url::Url::parse(doc.url().as_str()).ok()?;
            return store_path(&base.join(href).ok()?);
        }
        id = n.parent;
    }
    None
}

/// The page, painted band by band as it scrolls into view.
pub fn ui(ui: &mut Ui, c: &crate::theme::Palette, page: &mut Page) {
    let ctx = ui.ctx().clone();
    page.receive(&ctx);
    let s = ctx.pixels_per_point();
    let width = (ui.available_width() - 32.0).max(320.0) as u32;
    if page.asked_layout != Some((width, s)) {
        page.asked_layout = Some((width, s));
        let _ = page.ask.send(Ask::Layout(width, s));
    }
    if let Some(e) = &page.failed {
        ui.label(super::widgets::muted(ui, e));
        return;
    }
    let Some(((laid_w, laid_s), height)) = page.laid else {
        ui.centered_and_justified(|ui| ui.spinner());
        return;
    };
    let mut wanted = Vec::new();
    egui::ScrollArea::vertical().auto_shrink([false, false]).show_viewport(ui, |ui, view| {
        let origin = ui.min_rect().min + vec2(16.0, 0.0);
        let page_rect = egui::Rect::from_min_size(origin, vec2(laid_w as f32, height));
        let r = ui.allocate_rect(page_rect, egui::Sense::click());
        ui.painter().rect_filled(page_rect, 0.0, egui::Color32::WHITE);
        let bands = (height / BAND).ceil() as usize;
        for i in 0..bands {
            let top = i as f32 * BAND;
            if top > view.max.y + 200.0 || top + BAND < view.min.y - 200.0 {
                continue;
            }
            wanted.push(i);
            let rect = egui::Rect::from_min_size(origin + vec2(0.0, top), vec2(laid_w as f32, (height - top).min(BAND)));
            match page.bands.get(&i) {
                Some(tex) => {
                    let uv = egui::Rect::from_min_max(egui::pos2(0.0, 0.0), egui::pos2(1.0, 1.0));
                    ui.painter().image(tex.id(), rect, uv, egui::Color32::WHITE);
                }
                None => {
                    if page.asked.insert(i) {
                        let _ = page.ask.send(Ask::Band(i, laid_s));
                    }
                }
            }
        }
        ui.painter().rect_stroke(page_rect, 0.0, egui::Stroke::new(1.0, c.line), egui::StrokeKind::Outside);
        if r.clicked()
            && let Some(p) = r.interact_pointer_pos()
        {
            let at = p - origin;
            let _ = page.ask.send(Ask::Hit(at.x, at.y));
        }
    });
    if page.bands.len() > KEEP {
        let mut far: Vec<usize> = page.bands.keys().copied().filter(|i| !wanted.contains(i)).collect();
        let first = wanted.first().copied().unwrap_or(0);
        far.sort_by_key(|i| std::cmp::Reverse(i.abs_diff(first)));
        for i in far.into_iter().take(page.bands.len() - KEEP) {
            page.bands.remove(&i);
            page.asked.remove(&i);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_store_urls_name_files() {
        let u = |s: &str| url::Url::parse(s).unwrap();
        assert_eq!(store_path(&u("file:///store/site/a%20b.css?x#y")).as_deref(), Some("site/a b.css"));
        let base = u("file:///store/site/index.html");
        assert_eq!(store_path(&base.join("../../etc/passwd").unwrap()), None);
        assert_eq!(store_path(&base.join("img/x.png").unwrap()).as_deref(), Some("site/img/x.png"));
        assert_eq!(store_path(&u("https://example.com/x.png")), None);
        assert_eq!(store_path(&u("file:///etc/passwd")), None);
    }
}
