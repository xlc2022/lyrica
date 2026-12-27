//! The Images view: a prompt box with Fast or Quality, shape, count and an
//! optional picture to edit; results in the web's image grid.

use egui::{Align, Layout, RichText, Ui};
use serde_json::json;

use super::{Session, Waker, widgets as w};
use crate::agent::Event;
use crate::shared::negative_prompt;
use crate::state::ModelRef;
use crate::theme;
use crate::tools::{image_job, stamp};

pub enum Msg {
    Progress(Option<f64>),
    Done(Result<Vec<String>, String>),
}

pub struct ImagesView {
    pub prompt: String,
    // Kept in this view only. An empty override clears the recipe's negative prompt.
    negative: Option<(ModelRef, String)>,
    pub quality: bool,
    pub shape: usize,
    pub count: u32,
    pub source: Option<String>,
    pub busy: bool,
    pub progress: Option<f64>,
    pub error: Option<String>,
    /// The running job, so Stop can end it.
    pub task: Option<tokio::task::JoinHandle<()>>,
}

impl Default for ImagesView {
    fn default() -> Self {
        Self {
            prompt: String::new(),
            negative: None,
            quality: false,
            shape: 0,
            count: 1,
            source: None,
            busy: false,
            progress: None,
            error: None,
            task: None,
        }
    }
}

pub const SHAPES: [&str; 5] = ["1:1", "3:2", "2:3", "16:9", "9:16"];

pub fn handle(s: &mut Session, m: Msg) {
    let v = &mut s.images;
    match m {
        Msg::Progress(p) => v.progress = p,
        Msg::Done(r) => {
            v.busy = false;
            v.task = None;
            v.progress = None;
            if let Err(e) = r {
                v.error = Some(e);
            }
        }
    }
}

impl ImagesView {
    fn recipe_task(&self) -> &'static str {
        if self.source.is_some() {
            "image_edits"
        } else if self.quality {
            "quality_images"
        } else {
            "fast_images"
        }
    }
}

fn start(s: &mut Session, rt: &tokio::runtime::Runtime, waker: &Waker) {
    let v = &mut s.images;
    let edit = v.source.is_some();
    let task = v.recipe_task();
    let Some(target) = s.store.state().settings.tasks.get(task).cloned() else {
        v.error = Some("No recipe for this in Settings → Models.".into());
        return;
    };
    let Some(h) = s.hosts.get(&target.host) else {
        v.error = Some("The recipe's host isn't paired.".into());
        return;
    };
    let mut body = json!({ "recipe": target.model, "prompt": v.prompt.trim(), "count": v.count });
    if let Some((_, text)) = v.negative.as_ref().filter(|(model, _)| model == &target) {
        body["negativePrompt"] = json!(text);
    }
    if let Some(src) = &v.source {
        use base64::Engine;
        match s.store.read_file(src) {
            Ok(b) => body["image"] = json!(base64::engine::general_purpose::STANDARD.encode(&*b)),
            Err(e) => {
                v.error = Some(e.to_string());
                return;
            }
        }
    } else {
        body["aspectRatio"] = json!(SHAPES[v.shape]);
    }
    v.negative = None;
    v.busy = true;
    v.error = None;
    let (host, store, waker) = (h.host.clone(), s.store.clone(), waker.clone());
    v.task = Some(rt.spawn(async move {
        let w2 = waker.clone();
        let events = move |e: Event| {
            if let Event::Progress(p) = e {
                w2.send(super::Msg::Images(Msg::Progress(p)));
            }
        };
        let r = image_job(&host, if edit { "edit" } else { "create" }, body, &events).await.map_err(|e| e.to_string()).and_then(|pngs| {
            let stem = format!("images/{}", stamp(crate::state::now()));
            let mut saved = Vec::new();
            for png in pngs {
                saved.push(store.write_new_file(&format!("{stem}.png"), &png).map_err(|e| e.to_string())?);
            }
            Ok(saved)
        });
        waker.send(super::Msg::Images(Msg::Done(r)));
    }));
}

/// A drop on Images, sealed: its first picture is the one edited.
pub fn dropped(s: &mut Session, r: Result<Vec<String>, String>) {
    match r {
        Ok(paths) => match paths.into_iter().find(|p| crate::tools::mime(p).starts_with("image/")) {
            Some(p) => s.images.source = Some(p),
            None => s.images.error = Some("No image in what was dropped.".into()),
        },
        Err(e) => s.images.error = Some(e),
    }
}

pub fn ui(s: &mut Session, rt: &tokio::runtime::Runtime, waker: &Waker, ui: &mut Ui) {
    let c = w::p(ui);
    let store = s.store.clone();
    let pictures: Vec<String> = {
        let st = store.state();
        let mut v: Vec<(&String, u64)> =
            st.files.iter().filter(|(p, _)| crate::tools::mime(p).starts_with("image/")).map(|(p, e)| (p, e.modified)).collect();
        v.sort_by(|a, b| b.1.cmp(&a.1).then(b.0.cmp(a.0)));
        v.into_iter().map(|(p, _)| p.clone()).collect()
    };
    let mut go = false;
    egui::Frame::new().inner_margin(egui::Margin::symmetric(24, 10)).show(ui, |ui| {
        ui.horizontal(|ui| {
            ui.set_min_height(theme::TAP.1);
            ui.label(RichText::new("Images").font(theme::semibold(theme::CHAT)));
        });
    });
    ui.separator();
    let width = ui.available_width().min(760.0);
    ui.add_space(12.0);
    ui.horizontal(|ui| {
        ui.add_space(((ui.available_width() - width) / 2.0).max(16.0));
        let v = &mut s.images;
        egui::Frame::new().fill(c.panel).stroke(egui::Stroke::new(1.0, c.edge)).corner_radius(theme::RADIUS.1 as u8).inner_margin(10).show(
            ui,
            |ui| {
                ui.set_width(width - 52.0);
                ui.vertical(|ui| {
                    if let Some(src) = v.source.clone() {
                        ui.horizontal(|ui| {
                            ui.label(w::muted(ui, "Edit"));
                            ui.label(w::mono(ui, &src));
                            if w::icon_button_sm(ui, "close", "Make a new image instead").clicked() {
                                v.source = None;
                            }
                        });
                    }
                    ui.add(
                        egui::TextEdit::multiline(&mut v.prompt)
                            .hint_text(if v.source.is_some() { "What to change" } else { "Describe the image" })
                            .frame(egui::Frame::NONE)
                            .desired_rows(2)
                            .desired_width(f32::INFINITY)
                            .font(egui::FontId::proportional(theme::CHAT)),
                    );
                    ui.horizontal(|ui| {
                        if v.source.is_none() {
                            if let Some(i) = w::segmented(ui, &["Fast", "Quality"], usize::from(v.quality)) {
                                v.quality = i == 1;
                            }
                            w::combo("shape")
                                .selected_text(RichText::new(SHAPES[v.shape]).size(theme::META))
                                .width(70.0)
                                .show_ui(ui, |ui| {
                                    for (i, sh) in SHAPES.iter().enumerate() {
                                        ui.selectable_value(&mut v.shape, i, *sh);
                                    }
                                })
                                .response
                                .on_hover_text("Aspect ratio");
                        }
                        ui.add(egui::DragValue::new(&mut v.count).range(1..=16).prefix("× ")).on_hover_text("Images, at most 16");
                        let pick = w::secondary(ui, Some("image"), "Edit an image…", true);
                        if let Some(p) = super::files::pick_picture(&pick, &store) {
                            v.source = Some(p);
                        }
                        ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                            if v.busy {
                                // Stop in Create's place, as the chat has it in Send's.
                                if w::secondary(ui, Some("stop"), "Stop", true).clicked() {
                                    if let Some(t) = v.task.take() {
                                        t.abort();
                                    }
                                    v.busy = false;
                                    v.progress = None;
                                }
                            } else {
                                let label = if v.source.is_some() { "Edit" } else { "Create" };
                                if w::primary(ui, label, !v.prompt.trim().is_empty()).clicked() {
                                    go = true;
                                }
                            }
                        });
                    });
                    let target = store.state().settings.tasks.get(v.recipe_task()).cloned();
                    let negative = target.as_ref().and_then(|model| {
                        let recipe = s.hosts.get(&model.host)?.recipes.iter().find(|r| r["id"] == model.model)?;
                        Some((model, recipe["negativePrompt"]["value"].as_str()?, recipe["negativePrompt"]["source"].as_str()?))
                    });
                    if v.negative.as_ref().is_some_and(|(model, _)| negative.map(|(m, _, _)| m) != Some(model)) {
                        v.negative = None;
                    }
                    if let Some((model, value, source)) = negative {
                        let label = if v.negative.is_some() {
                            "Custom"
                        } else if value.is_empty() {
                            negative_prompt("none")
                        } else {
                            negative_prompt(match source {
                                "starter" => "starter",
                                "workflow" => "workflow",
                                _ => "recipe",
                            })
                        };
                        egui::CollapsingHeader::new(format!("{} · {label}", negative_prompt("label"))).id_salt("image-negative").show(
                            ui,
                            |ui| {
                                let mut custom = v.negative.is_some();
                                if ui.checkbox(&mut custom, "Override for this image").changed() {
                                    v.negative = custom.then(|| (model.clone(), value.to_owned()));
                                }
                                if let Some((_, text)) = &mut v.negative {
                                    ui.add(
                                        egui::TextEdit::multiline(text)
                                            .desired_rows(2)
                                            .desired_width(f32::INFINITY)
                                            .char_limit(4096)
                                            .hint_text(negative_prompt("none")),
                                    );
                                } else if !value.is_empty() {
                                    ui.label(value);
                                }
                            },
                        );
                    }
                    if v.busy {
                        match v.progress {
                            Some(p) => ui.add(egui::ProgressBar::new(p as f32).show_percentage()),
                            None => ui.add(egui::ProgressBar::new(0.0).animate(true)),
                        };
                    }
                    if let Some(e) = &v.error {
                        w::error(ui, e);
                    }
                });
            },
        );
    });
    if go {
        start(s, rt, waker);
    }
    ui.add_space(12.0);
    let open = if pictures.is_empty() {
        ui.horizontal(|ui| {
            ui.add_space(24.0);
            ui.label(w::muted(ui, "No images yet."));
        });
        None
    } else {
        super::files::grid(ui, &store, &pictures, None, 180.0, 24.0)
    };
    // A picture dropped on the view goes into the store and is the one edited.
    if let Some(drop) = super::dropped_here(ui) {
        let n = drop.len();
        s.in_background(
            "Importing",
            n,
            move |store, folder| super::files::import_dropped(store, folder, &drop, "uploads").map_err(|e| e.to_string()),
            |r| super::Msg::Dropped(super::Dropped::Images, r),
        );
    }
    super::drop_hint(ui, "Drop to edit", "will be sealed into the store under uploads");
    if let Some(p) = open {
        super::viewer::open(s, &p);
    }
}
