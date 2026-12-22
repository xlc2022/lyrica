//! PDF pages through hayro, a PDF rasteriser in safe Rust. One worker
//! thread per open document holds the decrypted bytes; pages are drawn on
//! request at the window's scale and only the pages near the view are kept
//! as textures. Closing the viewer drops the worker and its copy.

use std::collections::{HashMap, HashSet};
use std::sync::Arc;
use std::sync::mpsc::{Receiver, Sender, channel};

use egui::{ColorImage, TextureHandle, TextureOptions, Ui, Vec2, vec2};
use hayro::hayro_interpret::InterpreterSettings;
use hayro::hayro_interpret::font::FontQuery;
use hayro::hayro_syntax::Pdf;
use hayro::vello_cpu::color::palette::css::WHITE;
use hayro::{PixmapSettings, RenderCache, RenderSettings};
use zeroize::Zeroizing;

use crate::state::Store;

/// Pages drawn wider than this are drawn smaller (a texture limit).
const MAX_SIDE: f32 = 4096.0;
/// Textures kept: the pages in view and a few either side.
const KEEP: usize = 12;
const GAP: f32 = 16.0;

enum Answer {
    Sizes(Result<Vec<Vec2>, String>),
    Page(usize, f32, ColorImage),
}

pub struct Doc {
    ask: Sender<(usize, f32)>,
    answers: Receiver<Answer>,
    pub sizes: Option<Result<Vec<Vec2>, String>>,
    pages: HashMap<usize, (f32, TextureHandle)>,
    /// Pages being drawn, each with its scale.
    asked: HashSet<(usize, u32)>,
    pub zoom: f32,
    pub at: usize,
}

impl Doc {
    /// Reads the file at `path` on its own thread and draws its pages there.
    pub fn open(ctx: &egui::Context, store: Arc<Store>, path: &str) -> Doc {
        let (ask, asks) = channel::<(usize, f32)>();
        let (answer, answers) = channel();
        let ctx = ctx.clone();
        let path = path.to_string();
        std::thread::spawn(move || match store.read_file(&path) {
            Ok(bytes) => {
                drop(store);
                worker(bytes, asks, answer, ctx);
            }
            Err(e) => {
                let _ = answer.send(Answer::Sizes(Err(e.to_string())));
                ctx.request_repaint();
            }
        });
        Doc { ask, answers, sizes: None, pages: HashMap::new(), asked: HashSet::new(), zoom: 1.0, at: 0 }
    }

    pub fn count(&self) -> Option<usize> {
        match &self.sizes {
            Some(Ok(s)) => Some(s.len()),
            _ => None,
        }
    }

    fn receive(&mut self, ctx: &egui::Context) {
        loop {
            let a = match self.answers.try_recv() {
                Ok(a) => a,
                // The reader ends only with its document: it failed.
                Err(std::sync::mpsc::TryRecvError::Disconnected) if !matches!(self.sizes, Some(Err(_))) => {
                    self.sizes = Some(Err(super::viewer::STOPPED.into()));
                    break;
                }
                Err(_) => break,
            };
            match a {
                Answer::Sizes(s) => self.sizes = Some(s),
                Answer::Page(i, scale, img) => {
                    let tex = ctx.load_texture(format!("pdf-page-{i}"), img, TextureOptions::LINEAR);
                    self.pages.insert(i, (scale, tex));
                    self.asked.remove(&key(i, scale));
                }
            }
        }
    }
}

fn worker(bytes: Zeroizing<Vec<u8>>, asks: Receiver<(usize, f32)>, answer: Sender<Answer>, ctx: egui::Context) {
    let pdf = match Pdf::new(bytes.to_vec()) {
        Ok(p) => p,
        Err(_) => {
            let _ = answer.send(Answer::Sizes(Err("Not a PDF this viewer can read.".into())));
            ctx.request_repaint();
            return;
        }
    };
    drop(bytes);
    let pages = pdf.pages();
    let sizes = pages.iter().map(|p| {
        let (w, h) = p.render_dimensions();
        vec2(w, h)
    });
    if answer.send(Answer::Sizes(Ok(sizes.collect()))).is_err() {
        return;
    }
    ctx.request_repaint();
    let settings = interpreter();
    let cache = RenderCache::new();
    while let Ok((i, scale)) = asks.recv() {
        let Some(page) = pages.get(i) else { continue };
        let (w, h) = page.render_dimensions();
        let fits = scale.min(MAX_SIDE / w.max(h).max(1.0));
        let px = hayro::render(
            page,
            &cache,
            &settings,
            &RenderSettings::default(),
            &PixmapSettings { x_scale: fits, y_scale: fits, bg_color: WHITE },
        );
        let size = [usize::from(px.width()), usize::from(px.height())];
        // White behind every page, so premultiplied and plain are the same.
        let img = ColorImage::from_rgba_premultiplied(size, px.data_as_u8_slice());
        // The scale asked for: a page at its limit isn't asked for again.
        if answer.send(Answer::Page(i, scale, img)).is_err() {
            return;
        }
        ctx.request_repaint();
    }
}

/// hayro's own fonts for the standard 14 and Latin fallbacks; the system's
/// CJK font for Chinese, Japanese and Korean text a PDF doesn't embed.
fn interpreter() -> InterpreterSettings {
    let base = InterpreterSettings::default();
    let standard = base.font_resolver.clone();
    InterpreterSettings {
        font_resolver: Arc::new(move |q: &FontQuery| {
            if let FontQuery::Fallback(f) = q
                && f.character_collection.is_some()
                && let Some(cjk) = crate::theme::cjk_font()
            {
                return Some((cjk as hayro::hayro_interpret::font::FontData, 0));
            }
            standard(q)
        }),
        ..base
    }
}

/// The pages, one under another, drawn as they come into view.
pub fn ui(ui: &mut Ui, c: &crate::theme::Palette, doc: &mut Doc, actual: bool) {
    let ctx = ui.ctx().clone();
    doc.receive(&ctx);
    let sizes = match &doc.sizes {
        None => {
            ui.centered_and_justified(|ui| ui.spinner());
            return;
        }
        Some(Err(e)) => {
            ui.label(super::widgets::muted(ui, e));
            return;
        }
        Some(Ok(s)) => s.clone(),
    };
    let ppp = ctx.pixels_per_point();
    let room = ui.available_width() - 48.0;
    let widest = sizes.iter().map(|s| s.x).fold(1.0, f32::max);
    // Fitted: the widest page fills the room, never past twice its size.
    // Actual size: a point is a pixel. Ctrl-plus and minus zoom either.
    if ui.input(|i| i.modifiers.command && (i.key_pressed(egui::Key::Plus) || i.key_pressed(egui::Key::Equals))) {
        doc.zoom = (doc.zoom * 1.25).min(4.0);
    }
    if ui.input(|i| i.modifiers.command && i.key_pressed(egui::Key::Minus)) {
        doc.zoom = (doc.zoom / 1.25).max(0.25);
    }
    let base = if actual { 1.0 } else { (room / widest).min(2.0) };
    let fit = base * doc.zoom;
    let mut wanted: Vec<usize> = Vec::new();
    egui::ScrollArea::both().auto_shrink([false, false]).show_viewport(ui, |ui, view| {
        let mut y = GAP;
        let mut first_seen = None;
        for (i, s) in sizes.iter().enumerate() {
            let shown = *s * fit;
            let top = y;
            y += shown.y + GAP;
            let x = ((ui.available_width() - shown.x) / 2.0).max(GAP);
            let rect = egui::Rect::from_min_size(ui.min_rect().min + vec2(x, top), shown);
            ui.allocate_rect(rect, egui::Sense::hover());
            let visible = top < view.max.y + 400.0 && top + shown.y > view.min.y - 400.0;
            if !visible {
                continue;
            }
            if first_seen.is_none() && top + shown.y > view.min.y {
                first_seen = Some(i);
            }
            wanted.push(i);
            let scale = fit * ppp;
            match doc.pages.get(&i) {
                Some((had, tex)) => {
                    ui.painter().rect_filled(rect, 0.0, egui::Color32::WHITE);
                    ui.painter().image(
                        tex.id(),
                        rect,
                        egui::Rect::from_min_max(egui::pos2(0.0, 0.0), egui::pos2(1.0, 1.0)),
                        egui::Color32::WHITE,
                    );
                    if (*had - scale).abs() / scale > 0.1 {
                        ask(doc, i, scale);
                    }
                }
                None => {
                    ui.painter().rect_filled(rect, 0.0, egui::Color32::WHITE);
                    ask(doc, i, scale);
                }
            }
            ui.painter().rect_stroke(rect, 0.0, egui::Stroke::new(1.0, c.line), egui::StrokeKind::Outside);
        }
        ui.allocate_space(vec2(1.0, GAP));
        if let Some(i) = first_seen {
            doc.at = i;
        }
    });
    // Forget textures far from the view.
    if doc.pages.len() > KEEP {
        let at = doc.at;
        let mut far: Vec<usize> = doc.pages.keys().copied().filter(|i| !wanted.contains(i)).collect();
        far.sort_by_key(|i| std::cmp::Reverse(i.abs_diff(at)));
        for i in far.into_iter().take(doc.pages.len() - KEEP) {
            doc.pages.remove(&i);
        }
    }
}

/// One request at a time per page and scale step.
fn key(i: usize, scale: f32) -> (usize, u32) {
    (i, (scale * 20.0) as u32)
}

fn ask(doc: &mut Doc, i: usize, scale: f32) {
    if doc.asked.insert(key(i, scale)) {
        let _ = doc.ask.send((i, scale));
    }
}
