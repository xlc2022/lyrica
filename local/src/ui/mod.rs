//! The window: Unlock, the sidebar, the views and the Settings drawer, in
//! the web interface's layout (the brief's "Interface"). Network and slow
//! work run on a tokio runtime and come back as `Msg`s.

pub mod chat;
pub mod files;
pub mod html;
pub mod images;
pub mod markdown;
pub mod media;
pub mod pdf;
pub mod settings;
pub mod translate;
pub mod viewer;
pub mod widgets;

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::mpsc::{Receiver, Sender, channel};
use std::time::{Duration, Instant};

use egui::{Align, Layout, RichText, Ui, vec2};
use serde_json::Value;

use crate::agent;
use crate::host::{Host, Pin};
use crate::state::{ModelRef, Store};
use crate::store::Vault;
use crate::theme;
use crate::tls::Identity;
use widgets as w;

/// Work that finished off the window's thread.
pub enum Msg {
    Opened(Result<Vault, String>),
    Status(String, Result<Value, String>),
    Models(String, Result<Vec<Value>, String>),
    Recipes(String, Result<Vec<Value>, String>),
    Paired(Result<Pin, String>),
    Chat(String, agent::Event),
    Images(images::Msg),
    Translate(translate::Msg),
    PassChanged(Result<(), String>),
    /// The name of a host unpaired here that couldn't be told.
    StillPaired(String),
}

/// Sends a `Msg` and wakes the window.
#[derive(Clone)]
pub struct Waker {
    tx: Sender<Msg>,
    ctx: egui::Context,
}

impl Waker {
    pub fn send(&self, m: Msg) {
        let _ = self.tx.send(m);
        self.ctx.request_repaint();
    }
}

/// A paired host as the window sees it.
pub struct HostView {
    pub host: Host,
    pub status: Option<Result<Value, String>>,
    pub models: Vec<Value>,
    pub recipes: Vec<Value>,
}

#[derive(Clone, PartialEq)]
pub enum View {
    Chat(String),
    Images,
    Translate,
    Files,
}

/// The open store and everything shown from it.
pub struct Session {
    pub folder: PathBuf,
    pub store: Arc<Store>,
    pub id: Arc<Identity>,
    pub hosts: HashMap<String, HostView>,
    pub view: View,
    pub chats: HashMap<String, chat::ChatView>,
    pub settings: settings::Drawer,
    pub files: files::FilesView,
    pub viewer: Option<viewer::Viewer>,
    pub images: images::ImagesView,
    pub translate: translate::TranslateView,
    pub can_run: bool,
    pub rename: Option<(String, String)>,
    /// A chat's system prompt being edited: its ID and the text.
    pub system_prompt: Option<(String, String)>,
    pub delete_chat: Option<String>,
    /// Text a menu asked to put on the clipboard.
    pub copy_text: Option<String>,
    pub rt: tokio::runtime::Handle,
}

#[derive(Default)]
struct Gate {
    pass: String,
    repeat: String,
    error: Option<String>,
    busy: bool,
    wrong: u32,
    wait_until: Option<Instant>,
}

pub struct App {
    folder: PathBuf,
    rt: tokio::runtime::Runtime,
    rx: Receiver<Msg>,
    waker: Waker,
    landlock_off: bool,
    gate: Gate,
    session: Option<Session>,
}

/// A choice in a model picker: what it points at and how it reads.
pub struct Choice {
    pub r: ModelRef,
    pub label: String,
    pub host: String,
    pub tip: String,
}

/// What was dropped on the window this frame, if anything: the paths.
pub fn dropped_here(ui: &Ui) -> Option<Vec<PathBuf>> {
    let paths: Vec<PathBuf> =
        ui.input(|i| i.raw.dropped_files.iter().map(|f| f.path().to_path_buf()).filter(|p| p.is_absolute()).collect());
    (!paths.is_empty()).then_some(paths)
}

/// While files are dragged over the window: a dashed accent edge round the
/// view and a card saying where they go (the web's drop zone).
pub fn drop_hint(ui: &Ui, title: &str, what: &str) {
    let n = ui.input(|i| i.raw.hovered_files.len());
    if n == 0 {
        return;
    }
    let c = widgets::p(ui);
    let rect = ui.clip_rect().shrink(16.0);
    let painter = ui.ctx().layer_painter(egui::LayerId::new(egui::Order::Foreground, egui::Id::unique("drop-hint")));
    painter.rect_filled(rect, 12.0, c.accent.gamma_multiply(0.08));
    let pts = [rect.left_top(), rect.right_top(), rect.right_bottom(), rect.left_bottom(), rect.left_top()];
    painter.extend(egui::Shape::dashed_line(&pts, egui::Stroke::new(2.0, c.accent), 8.0, 6.0));
    let files = if n == 1 { "1 file".to_string() } else { format!("{n} files") };
    let head = painter.layout_no_wrap(title.to_string(), theme::semibold(theme::BODY), c.fg);
    let sub = painter.layout_no_wrap(format!("{files} · {what}"), egui::FontId::proportional(theme::META), c.muted);
    let size = vec2(head.size().x.max(sub.size().x) + 36.0, head.size().y + sub.size().y + 28.0);
    let card = egui::Rect::from_center_size(rect.center(), size);
    painter.rect(card, 10.0, c.panel, egui::Stroke::new(1.0, c.line), egui::StrokeKind::Inside);
    painter.galley(egui::pos2(card.center().x - head.size().x / 2.0, card.top() + 12.0), head, c.fg);
    let y = card.bottom() - 12.0 - sub.size().y;
    painter.galley(egui::pos2(card.center().x - sub.size().x / 2.0, y), sub, c.muted);
    ui.ctx().request_repaint();
}

/// A model's short name: its file or folder name without `.gguf`.
pub fn short(id: &str) -> String {
    if id == "koharu" {
        return "Headless Koharu".into();
    }
    let last = id.rsplit('/').next().unwrap_or(id);
    last.strip_suffix(".gguf").unwrap_or(last).to_string()
}

impl Session {
    pub fn host_name(&self, fp: &str) -> String {
        self.hosts.get(fp).map(|h| h.host.pin.name.clone()).unwrap_or_else(|| "unpaired host".into())
    }

    /// Text models across hosts that fit `want` (a test on the model entry).
    pub fn models(&self, want: impl Fn(&Value) -> bool) -> Vec<Choice> {
        let mut out = Vec::new();
        for (fp, h) in &self.hosts {
            for m in h.models.iter().filter(|m| want(m)) {
                let id = m["id"].as_str().unwrap_or("").to_string();
                out.push(Choice {
                    label: short(&id),
                    // A host's forget erases llama.cpp slots; vLLM's prefix cache has no erase (host/API.md, "Forget").
                    tip: if m["server"] == "vllm" {
                        format!("{id}\nThe host keeps a chat's text in memory after the chat is deleted, until the model unloads.")
                    } else {
                        id.clone()
                    },
                    r: ModelRef { host: fp.clone(), model: id },
                    host: h.host.pin.name.clone(),
                });
            }
        }
        out.sort_by(|a, b| (&a.label, &a.host).cmp(&(&b.label, &b.host)));
        out
    }

    /// Image recipes across hosts that do `action` and fit `want`.
    pub fn recipes(&self, action: &str, want: impl Fn(&Value) -> bool) -> Vec<Choice> {
        let mut out = Vec::new();
        for (fp, h) in &self.hosts {
            for r in &h.recipes {
                let does = r["does"].as_array().map(|d| d.iter().any(|x| x == action)).unwrap_or(false);
                if does && r["ready"].as_bool() != Some(false) && want(r) {
                    out.push(Choice {
                        label: r["name"].as_str().unwrap_or("Recipe").to_string(),
                        tip: r["arch"].as_str().unwrap_or("").to_string(),
                        r: ModelRef { host: fp.clone(), model: r["id"].as_str().unwrap_or("").to_string() },
                        host: h.host.pin.name.clone(),
                    });
                }
            }
        }
        out.sort_by(|a, b| a.label.cmp(&b.label));
        out
    }

    /// A model's entry on its host, if the host listed it.
    pub fn model_entry(&self, r: &ModelRef) -> Option<&Value> {
        self.hosts.get(&r.host)?.models.iter().find(|m| m["id"] == r.model.as_str())
    }

    pub fn task(&self, key: &str) -> Option<ModelRef> {
        self.store.state().settings.tasks.get(key).cloned()
    }

    /// The Conversation model: the open chat's, else the one new chats
    /// start with. The chat header and Settings → Models both show this.
    pub fn conversation(&self) -> Option<ModelRef> {
        let st = self.store.state();
        let own = match &self.view {
            View::Chat(id) => st.chats.iter().find(|m| &m.id == id).and_then(|m| m.model.clone()),
            _ => None,
        };
        own.or_else(|| st.settings.tasks.get("conversation").cloned())
    }

    /// A Conversation pick from either picker, with the name the host
    /// listed: the open chat's model and the one new chats start with.
    pub fn set_conversation(&self, pick: Option<(ModelRef, String)>) {
        let open = match &self.view {
            View::Chat(id) => Some(id.clone()),
            _ => None,
        };
        let _ = self.store.update(|st| {
            if let Some(m) = open.and_then(|id| st.chats.iter_mut().find(|m| m.id == id)) {
                m.model = pick.as_ref().map(|(r, _)| r.clone());
            }
            match pick {
                Some((r, name)) => {
                    st.settings.tasks.insert("conversation".into(), r);
                    st.settings.task_names.insert("conversation".into(), name);
                }
                None => {
                    st.settings.tasks.remove("conversation");
                    st.settings.task_names.remove("conversation");
                }
            }
        });
    }
}

pub fn is_chat(m: &Value) -> bool {
    m["kind"] == "chat"
}

impl App {
    pub fn new(cc: &eframe::CreationContext<'_>, folder: PathBuf, landlock_off: bool) -> Self {
        theme::install(&cc.egui_ctx);
        egui_extras::install_image_loaders(&cc.egui_ctx);
        let (tx, rx) = channel();
        let rt = tokio::runtime::Builder::new_multi_thread().worker_threads(2).enable_all().build().expect("a runtime");
        Self { folder, rt, rx, waker: Waker { tx, ctx: cc.egui_ctx.clone() }, landlock_off, gate: Gate::default(), session: None }
    }

    fn open(&mut self, create: bool) {
        let folder = self.folder.clone();
        let pass = zeroize::Zeroizing::new(std::mem::take(&mut self.gate.pass));
        self.gate.repeat.clear();
        self.gate.busy = true;
        self.gate.error = None;
        let waker = self.waker.clone();
        std::thread::spawn(move || {
            let r = Vault::folder(&folder).and_then(|dir| if create { Vault::create(dir, &pass) } else { Vault::unlock(dir, &pass) });
            waker.send(Msg::Opened(r.map_err(|e| e.to_string())));
        });
    }

    fn opened(&mut self, ctx: &egui::Context, vault: Vault) {
        let r = (|| -> anyhow::Result<Session> {
            let store = Arc::new(Store::open(vault)?);
            let id = Arc::new(store.identity()?);
            let pins = store.state().hosts.clone();
            let mut hosts = HashMap::new();
            for pin in pins {
                hosts.insert(
                    pin.fingerprint.clone(),
                    HostView { host: Host::new(&id, pin)?, status: None, models: vec![], recipes: vec![] },
                );
            }
            let first = store.state().chats.first().map(|c| c.id.clone());
            Ok(Session {
                folder: self.folder.clone(),
                store,
                id,
                hosts,
                view: first.map(View::Chat).unwrap_or(View::Images),
                chats: HashMap::new(),
                settings: settings::Drawer::default(),
                files: files::FilesView::default(),
                viewer: None,
                images: images::ImagesView::default(),
                translate: translate::TranslateView::default(),
                can_run: crate::sandbox::can_run_commands(),
                rename: None,
                delete_chat: None,
                copy_text: None,
                system_prompt: None,
                rt: self.rt.handle().clone(),
            })
        })();
        match r {
            Ok(mut s) => {
                if s.store.state().chats.is_empty() {
                    chat::new_chat(&mut s);
                }
                let keys: Vec<String> = s.hosts.keys().cloned().collect();
                for fp in keys {
                    refresh(&self.rt, &self.waker, &s, &fp);
                }
                self.session = Some(s);
                self.gate = Gate::default();
            }
            Err(e) => self.gate.error = Some(e.to_string()),
        }
        ctx.request_repaint();
    }

    /// Closes the store: asks each host to forget, drops the key and every
    /// decrypted picture the window holds.
    pub fn lock(&mut self, ctx: &egui::Context) {
        if let Some(s) = self.session.take() {
            for h in s.hosts.values() {
                let host = h.host.clone();
                let _ = self.rt.block_on(async move { tokio::time::timeout(Duration::from_secs(3), host.forget()).await });
            }
            for c in s.chats.values() {
                if let Some(live) = &c.live {
                    live.task.abort();
                }
            }
        }
        viewer::forget(ctx);
    }

    fn handle(&mut self, ctx: &egui::Context, m: Msg) {
        if let Msg::Opened(r) = m {
            self.gate.busy = false;
            match r {
                Ok(v) => self.opened(ctx, v),
                Err(e) => {
                    self.gate.wrong += 1;
                    if self.gate.wrong >= 5 {
                        self.gate.wait_until = Some(Instant::now() + Duration::from_secs(60));
                        self.gate.wrong = 0;
                    }
                    self.gate.error = Some(e);
                }
            }
            return;
        }
        let Some(s) = self.session.as_mut() else {
            return;
        };
        match m {
            Msg::Status(fp, r) => {
                if let Some(h) = s.hosts.get_mut(&fp) {
                    h.status = Some(r);
                }
            }
            Msg::Models(fp, r) => {
                if let (Some(h), Ok(list)) = (s.hosts.get_mut(&fp), r) {
                    h.models = list;
                }
            }
            Msg::Recipes(fp, r) => {
                if let (Some(h), Ok(list)) = (s.hosts.get_mut(&fp), r) {
                    h.recipes = list;
                }
            }
            Msg::Paired(r) => settings::paired(s, &self.rt, &self.waker, r),
            Msg::Chat(id, e) => chat::event(s, &id, e),
            Msg::Images(m) => images::handle(s, m),
            Msg::Translate(m) => translate::handle(s, m),
            Msg::PassChanged(r) => settings::pass_changed(s, r),
            Msg::StillPaired(name) => s.settings.still_paired.push(name),
            Msg::Opened(_) => {}
        }
    }

    fn gate_ui(&mut self, ui: &mut Ui) {
        let c = w::p(ui);
        let exists = Vault::folder(&self.folder).map(|d| Vault::exists(&d)).unwrap_or(false);
        let wait = self.gate.wait_until.map(|t| t.saturating_duration_since(Instant::now())).filter(|d| !d.is_zero());
        if wait.is_some() {
            ui.ctx().request_repaint_after(Duration::from_secs(1));
        }
        egui::CentralPanel::default().frame(egui::Frame::new().fill(c.bg)).show(ui, |ui| {
            ui.vertical_centered(|ui| {
                ui.add_space((ui.available_height() / 2.0 - 160.0).max(24.0));
                w::card(ui, |ui| {
                    ui.set_width(360.0);
                    ui.vertical(|ui| {
                        w::heading(ui, "Lyrica Local", theme::TITLE);
                        ui.label(w::mono(ui, self.folder.display().to_string()));
                        if self.landlock_off {
                            ui.label(RichText::new("Folder confinement off (--no-landlock).").color(c.warn).size(theme::META));
                        }
                        ui.add_space(8.0);
                        let go = if exists {
                            ui.label(w::muted(ui, "Passphrase"));
                            let r = w::field(ui, &mut self.gate.pass, "", true, 360.0);
                            w::autofocus(ui, &r);
                            w::submitted(ui, &r)
                        } else {
                            ui.label(w::muted(ui, "New passphrase"));
                            let r = w::field(ui, &mut self.gate.pass, "", true, 360.0);
                            if ui.memory(|m| m.focused().is_none()) {
                                w::autofocus(ui, &r);
                            }
                            ui.label(w::muted(ui, "Repeat"));
                            let r2 = w::field(ui, &mut self.gate.repeat, "", true, 360.0);
                            w::mismatch(ui, &self.gate.pass, &self.gate.repeat);
                            let _ = r;
                            w::submitted(ui, &r2)
                        };
                        if let Some(e) = &self.gate.error {
                            w::error(ui, e);
                        }
                        if let Some(d) = wait {
                            ui.label(w::muted(ui, format!("Too many tries. Next try in {} s.", d.as_secs() + 1)));
                        }
                        if !exists {
                            ui.label(w::muted(ui, "Nothing can be recovered without it."));
                        }
                        ui.add_space(4.0);
                        let ready = !self.gate.busy
                            && wait.is_none()
                            && if exists {
                                !self.gate.pass.is_empty()
                            } else {
                                !self.gate.pass.is_empty() && self.gate.pass == self.gate.repeat
                            };
                        w::actions(ui, |ui| {
                            let label = if self.gate.busy {
                                "Opening…"
                            } else if exists {
                                "Unlock"
                            } else {
                                "Create"
                            };
                            if (w::primary(ui, label, ready).clicked() || go) && ready {
                                self.open(!exists);
                            }
                        });
                    });
                });
            });
        });
    }

    fn sidebar(&mut self, ui: &mut Ui) {
        let c = w::p(ui);
        let folder = self.folder.display().to_string();
        let Some(s) = self.session.as_mut() else {
            return;
        };
        egui::Panel::left("sidebar")
            .exact_size(260.0)
            .resizable(false)
            .frame(egui::Frame::new().fill(c.side).inner_margin(egui::Margin::symmetric(8, 12)).stroke(egui::Stroke::new(1.0, c.line)))
            .show(ui, |ui| {
                ui.spacing_mut().item_spacing.y = 2.0;
                ui.horizontal(|ui| {
                    ui.add_space(10.0);
                    ui.label(RichText::new("Lyrica Local").font(theme::semibold(theme::CHAT)));
                });
                ui.add_space(10.0);
                if nav(ui, Some("plus"), "New chat", false).clicked() {
                    chat::new_chat(s);
                }
                for (v, icon, label) in
                    [(View::Images, "image", "Images"), (View::Translate, "translate", "Translate"), (View::Files, "folder", "Files")]
                {
                    if nav(ui, Some(icon), label, s.view == v && s.viewer.is_none()).clicked() {
                        s.view = v;
                        s.viewer = None;
                    }
                }
                ui.add_space(12.0);
                ui.horizontal(|ui| {
                    ui.add_space(10.0);
                    w::eyebrow(ui, "Chats");
                });
                let foot = 52.0;
                let chats = s.store.state().chats.clone();
                egui::ScrollArea::vertical().max_height(ui.available_height() - foot).auto_shrink([false, false]).show(ui, |ui| {
                    for meta in chats.iter() {
                        let on = s.view == View::Chat(meta.id.clone()) && s.viewer.is_none();
                        let working = s.chats.get(&meta.id).map(|v| v.live.is_some()).unwrap_or(false);
                        let r = nav(ui, None, &meta.title, on);
                        if r.clicked() {
                            s.view = View::Chat(meta.id.clone());
                            s.viewer = None;
                        }
                        let r = if working {
                            ui.painter().circle_filled(egui::pos2(r.rect.right() - 12.0, r.rect.center().y), 4.0, c.info);
                            r.on_hover_text("Working")
                        } else {
                            r
                        };
                        r.context_menu(|ui| {
                            if ui.button("Rename…").clicked() {
                                s.rename = Some((meta.id.clone(), meta.title.clone()));
                                ui.close();
                            }
                            if ui.button(RichText::new("Delete…").color(c.danger)).clicked() {
                                s.delete_chat = Some(meta.id.clone());
                                ui.close();
                            }
                        });
                    }
                });
                ui.with_layout(Layout::bottom_up(Align::Min), |ui| {
                    ui.horizontal(|ui| {
                        ui.add_space(10.0);
                        ui.add(egui::Label::new(w::mono(ui, &folder).color(c.muted).size(theme::CAPTION)).truncate())
                            .on_hover_text(&folder);
                        ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                            if w::icon_button(ui, "gear", "Settings").clicked() {
                                s.settings.open = !s.settings.open;
                            }
                        });
                    });
                    ui.separator();
                });
            });
    }

    fn dialogs(&mut self, ui: &mut Ui) {
        let Some(s) = self.session.as_mut() else {
            return;
        };
        if let Some((id, title)) = s.rename.as_mut() {
            let mut done = None;
            w::modal(ui, "rename-chat").show(ui.ctx(), |ui| {
                ui.set_width(360.0);
                w::heading(ui, "Rename chat", theme::CHAT);
                let r = w::field(ui, title, "", false, 360.0);
                w::autofocus(ui, &r);
                let enter = w::submitted(ui, &r);
                w::actions(ui, |ui| {
                    if w::primary(ui, "Rename", !title.trim().is_empty()).clicked() || (enter && !title.trim().is_empty()) {
                        done = Some(true);
                    }
                    if w::cancel(ui) {
                        done = Some(false);
                    }
                });
            });
            if let Some(ok) = done {
                if ok {
                    let (id, title) = (id.clone(), title.trim().chars().take(120).collect::<String>());
                    let _ = s.store.update(|st| {
                        if let Some(m) = st.chats.iter_mut().find(|m| m.id == id) {
                            m.title = title;
                        }
                    });
                }
                s.rename = None;
            }
        }
        if let Some((id, text)) = s.system_prompt.as_mut() {
            let mut done = None;
            w::modal(ui, "system-prompt").show(ui.ctx(), |ui| {
                ui.set_width(520.0);
                w::heading(ui, "System prompt", theme::CHAT);
                ui.label(w::muted(ui, "Sent before every message of this chat."));
                ui.add_space(6.0);
                let r = ui.add(
                    egui::TextEdit::multiline(text)
                        .hint_text("None")
                        .desired_rows(8)
                        .desired_width(f32::INFINITY)
                        .font(egui::FontId::proportional(theme::BODY)),
                );
                w::autofocus(ui, &r);
                w::actions(ui, |ui| {
                    if w::primary(ui, "Save", true).clicked() {
                        done = Some(true);
                    }
                    if w::cancel(ui) {
                        done = Some(false);
                    }
                });
            });
            if let Some(ok) = done {
                if ok {
                    let (id, text) = (id.clone(), text.trim().to_string());
                    let _ = s.store.update(|st| {
                        if let Some(m) = st.chats.iter_mut().find(|m| m.id == id) {
                            m.system = text;
                        }
                    });
                }
                s.system_prompt = None;
            }
        }
        if let Some(id) = s.delete_chat.clone() {
            let mut done = None;
            let c = w::p(ui);
            w::modal(ui, "delete-chat").show(ui.ctx(), |ui| {
                ui.set_width(360.0);
                let title = s.store.state().chats.iter().find(|m| m.id == id).map(|m| m.title.clone()).unwrap_or_default();
                w::heading(ui, "Delete chat?", theme::CHAT);
                ui.label(w::muted(ui, format!("{title}'s messages are deleted for good. Files stay. This can't be undone.")));
                w::actions(ui, |ui| {
                    let b = egui::Button::new(RichText::new("Delete").color(egui::Color32::WHITE).font(theme::semibold(theme::BODY)))
                        .stroke(egui::Stroke::NONE)
                        .fill(c.danger)
                        .min_size(vec2(0.0, theme::TAP.1));
                    if ui.add(b).clicked() {
                        done = Some(true);
                    }
                    if w::cancel(ui) {
                        done = Some(false);
                    }
                });
            });
            if let Some(ok) = done {
                if ok {
                    chat::delete(s, &self.rt, &id);
                }
                s.delete_chat = None;
            }
        }
    }
}

/// Fetches a host's status, models and recipes.
pub fn refresh(rt: &tokio::runtime::Runtime, waker: &Waker, s: &Session, fp: &str) {
    let Some(h) = s.hosts.get(fp) else { return };
    let host = h.host.clone();
    let (waker, fp) = (waker.clone(), fp.to_string());
    rt.spawn(async move {
        let st = host.status().await.map_err(|e| e.to_string());
        let up = st.is_ok();
        waker.send(Msg::Status(fp.clone(), st));
        if up {
            waker.send(Msg::Models(fp.clone(), host.models().await.map_err(|e| e.to_string())));
            waker.send(Msg::Recipes(fp, host.recipes().await.map_err(|e| e.to_string())));
        }
    });
}

/// A sidebar row: optional icon and a label, filled while current.
pub fn nav(ui: &mut Ui, icon: Option<&str>, label: &str, on: bool) -> egui::Response {
    let c = w::p(ui);
    let (rect, r) = ui.allocate_exact_size(vec2(ui.available_width(), theme::TAP.1), egui::Sense::click());
    let fill = if on {
        c.selected
    } else if r.hovered() {
        c.hover
    } else {
        egui::Color32::TRANSPARENT
    };
    ui.painter().rect_filled(rect, 8, fill);
    let mut x = rect.min.x + 10.0;
    if let Some(i) = icon {
        crate::icons::paint(ui, egui::Rect::from_min_size(egui::pos2(x, rect.center().y - 8.0), egui::Vec2::splat(16.0)), i, c.muted);
        x += 24.0;
    }
    let galley = ui.painter().layout(
        label.to_string(),
        if on { theme::semibold(theme::BODY) } else { egui::FontId::proportional(theme::BODY) },
        c.fg,
        rect.right() - x - 24.0,
    );
    let row = galley.rows.first().map(|r| r.row.clone());
    let galley = match row {
        Some(_) if galley.rows.len() > 1 => ui.painter().layout_no_wrap(
            format!("{}…", label.chars().take(28).collect::<String>()),
            egui::FontId::proportional(theme::BODY),
            c.fg,
        ),
        _ => galley,
    };
    ui.painter().galley(egui::pos2(x, rect.center().y - galley.size().y / 2.0), galley, c.fg);
    r
}

impl eframe::App for App {
    fn ui(&mut self, ui: &mut Ui, _frame: &mut eframe::Frame) {
        let ctx = ui.ctx().clone();
        while let Ok(m) = self.rx.try_recv() {
            self.handle(&ctx, m);
        }
        if self.session.is_none() {
            self.gate_ui(ui);
            return;
        }
        if settings::drawer(self, ui) {
            self.lock(&ctx);
            return;
        }
        self.sidebar(ui);
        let c = w::p(ui);
        let s = self.session.as_mut().expect("unlocked");
        egui::CentralPanel::default().frame(egui::Frame::new().fill(c.bg)).show(ui, |ui| {
            if s.viewer.is_some() {
                viewer::ui(s, ui);
                return;
            }
            match s.view.clone() {
                View::Chat(id) => chat::ui(s, &self.rt, &self.waker, ui, &id),
                View::Images => images::ui(s, &self.rt, &self.waker, ui),
                View::Translate => translate::ui(s, &self.rt, &self.waker, ui),
                View::Files => {
                    let f = s.folder.clone();
                    files::ui(s, ui, &f)
                }
            }
        });
        self.dialogs(ui);
        if let Some(t) = self.session.as_mut().and_then(|s| s.copy_text.take()) {
            ui.ctx().copy_text(t);
        }
    }

    fn on_exit(&mut self, _gl: Option<&eframe::glow::Context>) {
        let ctx = self.waker.ctx.clone();
        self.lock(&ctx);
    }
}
