//! The Settings drawer (as the web's: title, Close at top right, sections):
//! Models (a model per task), Hosts, Commands and Folder.

use egui::{Align, Layout, RichText, ScrollArea, Ui};

use super::{App, HostView, Msg, Session, Waker, is_chat, widgets as w};
use crate::host::{self, Host, Pin};
use crate::sandbox::Commands;
use crate::shared;
use crate::state::{ModelRef, RunApproval, TASKS, task_name};
use crate::theme;

#[derive(Default)]
pub struct Drawer {
    pub open: bool,
    /// The chat that opened Thread settings. The sidebar opens app settings instead.
    pub thread: Option<String>,
    pub pair: Option<PairForm>,
    /// Counts pairings, so an answer goes only to the form that asked.
    pairings: u64,
    pub pass: Option<PassForm>,
    pub unpair: Option<String>,
    /// Hosts unpaired here that couldn't be told, so they may still list this client.
    pub still_paired: Vec<String>,
    /// The default system prompt while it is typed: sealed once the field
    /// lets go of the focus, the drawer closes or the store locks, not on
    /// every key (each save encrypts and syncs the whole state).
    pub system_draft: Option<String>,
    /// LoRA strengths and Read aloud's speed while typed, by field: saved
    /// when the field is left or Enter is pressed.
    pub typed: std::collections::HashMap<String, String>,
}

/// Seals a typed default system prompt.
pub fn flush_system(s: &mut Session) {
    if let Some(text) = s.settings.system_draft.take() {
        let _ = s.store.update(|st| st.settings.system_prompt = text);
    }
}

pub struct PairForm {
    /// One per line (or apart by spaces or commas), tried in order.
    pub addresses: String,
    pub code: String,
    pub name: String,
    pub busy: bool,
    /// The number of its latest pairing.
    asked: u64,
    pub error: Option<String>,
    /// Pair again: the host's pin being replaced, its addresses kept.
    pub again: Option<(String, String)>,
    /// Paired: the fingerprint, shown before the dialog closes.
    pub done: Option<String>,
}

impl PairForm {
    fn new(addresses: String, again: Option<(String, String)>) -> Self {
        Self {
            addresses,
            code: String::new(),
            name: format!("Lyrica Local on {}", host::machine_name()),
            busy: false,
            asked: 0,
            error: None,
            again,
            done: None,
        }
    }
}

#[derive(Default)]
pub struct PassForm {
    pub current: String,
    pub new: String,
    pub repeat: String,
    pub busy: bool,
    pub error: Option<String>,
}

impl Drop for PassForm {
    fn drop(&mut self) {
        use zeroize::Zeroize;
        self.current.zeroize();
        self.new.zeroize();
        self.repeat.zeroize();
    }
}

/// The answer to pairing `asked`.
pub fn paired(s: &mut Session, rt: &tokio::runtime::Runtime, waker: &Waker, asked: u64, r: Result<Pin, String>) {
    let Some(form) = s.settings.pair.as_mut().filter(|f| f.asked == asked) else {
        // Cancelled meanwhile: a host that paired anyway is unpaired, unless it was paired before.
        if let Ok(pin) = r
            && !s.hosts.contains_key(&pin.fingerprint)
            && let Ok(host) = Host::new(&s.id, pin)
        {
            unpair(rt, waker, host);
        }
        return;
    };
    form.busy = false;
    match r {
        Ok(pin) => {
            let fp = pin.fingerprint.clone();
            let old = form.again.as_ref().map(|(f, _)| f.clone()).filter(|f| *f != fp);
            let saved = s.store.save_pin(&pin, old.as_deref());
            match saved.map_err(|e| e.to_string()).and_then(|_| Host::new(&s.id, pin).map_err(|e| e.to_string())) {
                Ok(host) => {
                    if let Some(old) = &old {
                        s.hosts.remove(old);
                    }
                    s.hosts.insert(fp.clone(), HostView { host, status: None, models: vec![], recipes: vec![] });
                    form.done = Some(fp.clone());
                    super::refresh(rt, waker, s, &fp);
                }
                Err(e) => form.error = Some(e),
            }
        }
        Err(e) => form.error = Some(e),
    }
}

/// Tells a host to forget this client; Settings reminds to revoke it there if it can't be told.
fn unpair(rt: &tokio::runtime::Runtime, waker: &Waker, host: Host) {
    let waker = waker.clone();
    rt.spawn(async move {
        let _ = host.forget().await;
        if host.unpair().await.is_err() {
            waker.send(Msg::StillPaired(host.pin.name.clone()));
        }
    });
}

/// What a host's updater is doing, and its tooltip, while the host can't
/// serve for it (web/src/hostUpdate.ts and `stateOf` in Models.tsx). A host
/// fetching new engines still serves.
fn updating(update: &serde_json::Value) -> Option<(&'static str, String)> {
    let step = update["state"].as_str()?;
    let engines = update["engines"].is_array();
    match step {
        "requested" | "fetching" | "downloading" if engines => return None,
        "requested" | "fetching" | "downloading" | "draining" | "building" | "rolling-back" => {}
        _ => return None,
    }
    if !update["models"].is_null() {
        return Some((shared::host_update("folders"), String::new()));
    }
    if engines {
        return Some((shared::host_update("engines"), String::new()));
    }
    let word = shared::host_update(if step == "downloading" { "requested" } else { step });
    let tip = update["tag"].as_str().map(shared::updating_to).unwrap_or_default();
    Some((word, tip))
}

/// A host's state as a dot, a word and a tooltip, as Settings → Hosts
/// and the sidebar's foot show it.
pub fn host_state(status: &Option<Result<serde_json::Value, String>>) -> (w::Dot, &'static str, String) {
    match status {
        None => (w::Dot::Idle, "Checking", String::new()),
        Some(Ok(v)) if let Some((word, tip)) = updating(&v["update"]) => (w::Dot::Info, word, tip),
        Some(Ok(v)) if v["state"] == "running" => (w::Dot::Up, shared::host_state("running"), String::new()),
        Some(Ok(v)) => {
            let state = v["state"].as_str().unwrap_or("");
            match state {
                "restarting" => (w::Dot::Info, shared::host_state(state), String::new()),
                "pausing" => (w::Dot::Away, shared::host_state(state), String::new()),
                _ => (w::Dot::Away, shared::host_state("paused"), state.to_string()),
            }
        }
        Some(Err(e)) => (w::Dot::Down, shared::host_state("unreachable"), e.clone()),
    }
}

pub fn pass_changed(s: &mut Session, r: Result<(), String>) {
    if let Some(f) = s.settings.pass.as_mut() {
        f.busy = false;
        match r {
            Ok(()) => s.settings.pass = None,
            Err(e) => f.error = Some(e),
        }
    }
}

/// Which models or recipes can do a task, as the web's task selects
/// (`fits` in web/src/Settings.tsx): Conversation lists chat models, Look at
/// images only those with vision, each image tier only recipes tagged for
/// it or for both, Image translation only translation pipelines.
fn choices(s: &Session, task: &str) -> Vec<super::Choice> {
    let tier = |not: &'static str| move |r: &serde_json::Value| r["useFor"] != not;
    match task {
        "conversation" => s.models(is_chat),
        "vision" => s.models(|m| is_chat(m) && m["capabilities"]["vision"].as_bool() == Some(true)),
        "fast_images" => s.recipes("create", tier("quality")),
        "quality_images" => s.recipes("create", tier("fast")),
        "image_edits" => s.recipes("edit", |_| true),
        "image_translation" => s.models(|m| m["kind"] == "translate"),
        "image_upscale" => s.recipes("upscale", |_| true),
        "read_aloud" => s.models(|m| m["kind"] == "speak" && !voices(m).is_empty()),
        _ => vec![],
    }
}

/// A pick: the model (None for none) and the name the host listed for it.
type Pick = Option<(ModelRef, String)>;

fn task_picker(ui: &mut Ui, s: &Session, task: &str, current: &Option<ModelRef>, saved: Option<&String>) -> Option<Pick> {
    let list = choices(s, task);
    let shown = match current {
        None => RichText::new("None"),
        Some(r) => match list.iter().find(|c| &c.r == r) {
            Some(c) if !s.hosts.get(&r.host).is_some_and(|h| matches!(h.status, Some(Err(_)))) => {
                RichText::new(format!("{} · {}", c.label, s.host_name(&r.host)))
            }
            // Not listed now (the host is away or dropped it): the last
            // known name, muted, never the recipe's id.
            _ => {
                let name = saved.cloned().unwrap_or_else(|| super::short(&r.model));
                RichText::new(format!("{name} · {}", s.host_name(&r.host))).color(w::p(ui).muted)
            }
        },
    };
    // Min and max width the same: every task's picker lines up.
    ui.set_max_width(234.0);
    let p = w::model_select(
        ui,
        ("task", task),
        shown.size(theme::META),
        234.0,
        &list,
        current.as_ref(),
        "No paired host has a model for this.",
    )?;
    Some(p.map(|i| (list[i].r.clone(), list[i].label.clone())))
}

/// A personal default per model copy, plus an optional override in this chat.
fn ablation(ui: &mut Ui, s: &Session, model: &ModelRef, thread: Option<&str>) {
    let (default, choice) = {
        let st = s.store.state();
        let choice = thread.and_then(|id| st.chats.iter().find(|m| m.id == id)).and_then(|m| m.ablate);
        (!st.settings.ablation_off.contains(model), choice)
    };
    let mut on = choice.unwrap_or(default);
    if let Some(id) = thread {
        if ui.checkbox(&mut on, shared::ablation("label")).changed() {
            super::chat::set_meta(s, id, |m| m.ablate = Some(on));
        }
        if choice.is_none() {
            ui.small(shared::ablation("following"));
        }
    } else if ui.checkbox(&mut on, shared::ablation("default")).changed() {
        let _ = s.store.update(|st| {
            if on {
                st.settings.ablation_off.remove(model);
            } else {
                st.settings.ablation_off.insert(model.clone());
            }
        });
    }
    ui.small(shared::ablation("hint"));
}

/// A typed number field, as the web's `<input type="number">` with its unit
/// after it: the draft is kept while typed and handed back, clamped and
/// rounded to hundredths, when the field is left or Enter is pressed;
/// `Some(None)` when it was emptied.
/// A typed number's limits and words: its placeholder, range, unit and tooltip.
struct Number<'a> {
    placeholder: &'a str,
    range: (f32, f32),
    unit: &'a str,
    label: &'a str,
}

fn number_field(
    ui: &mut Ui,
    typed: &mut std::collections::HashMap<String, String>,
    key: &str,
    now: Option<f32>,
    n: Number,
) -> Option<Option<f32>> {
    let mut text = typed.get(key).cloned().unwrap_or_else(|| now.map(|v| v.to_string()).unwrap_or_default());
    let mut out = None;
    ui.horizontal(|ui| {
        let r = ui.add(egui::TextEdit::singleline(&mut text).id_salt(("number", key)).desired_width(64.0).hint_text(n.placeholder));
        let r = r.on_hover_text(n.label);
        if r.changed() {
            typed.insert(key.to_string(), text.clone());
        }
        let commit = r.lost_focus() || (r.has_focus() && ui.input(|i| i.key_pressed(egui::Key::Enter)));
        if commit && let Some(t) = typed.remove(key) {
            let t = t.trim();
            if t.is_empty() {
                out = Some(None);
            } else if let Ok(v) = t.parse::<f32>()
                && v.is_finite()
            {
                out = Some(Some((v.clamp(n.range.0, n.range.1) * 100.0).round() / 100.0));
            }
        }
        ui.label(w::muted(ui, n.unit));
    });
    out
}

/// An adapter's name: its file name without `.gguf` (web/src/LoraStrengths.tsx).
fn lora_name(file: &str) -> String {
    let name = file.rsplit('/').next().unwrap_or(file);
    name.strip_suffix(".gguf").or_else(|| name.strip_suffix(".GGUF")).unwrap_or(name).to_string()
}

/// The LoRAs the chat's model loads, each with a typed strength "of 2":
/// empty follows the model's own (its placeholder), 0 turns it off for this
/// chat (web/src/LoraStrengths.tsx).
fn lora_strengths(ui: &mut Ui, s: &mut Session, id: &str, model: &ModelRef, loaded: &[(String, f32)]) {
    let chosen: Vec<crate::state::LoraStrength> = s
        .store
        .state()
        .chats
        .iter()
        .find(|m| m.id == id)
        .and_then(|m| m.loras.clone())
        .filter(|l| &l.model == model)
        .map(|l| l.list)
        .unwrap_or_default();
    ui.add_space(6.0);
    ui.label(RichText::new(shared::loras("label")).size(theme::BODY)).on_hover_text(shared::loras("tip"));
    let mut changed = None;
    for (file, own) in loaded {
        let now = chosen.iter().find(|x| &x.file == file).map(|x| x.strength);
        ui.horizontal(|ui| {
            ui.add_sized([150.0, theme::TAP.1], egui::Label::new(w::mono(ui, lora_name(file))).truncate()).on_hover_text(file);
            let label = format!("Strength of {}", lora_name(file));
            if let Some(v) = number_field(
                ui,
                &mut s.settings.typed,
                &format!("lora:{id}:{file}"),
                now,
                Number { placeholder: &own.to_string(), range: (0.0, 2.0), unit: shared::loras("of"), label: &label },
            ) {
                changed = Some((file.clone(), v));
            }
        });
    }
    if let Some((file, v)) = changed {
        let mut list: Vec<_> = chosen.iter().filter(|x| x.file != file).cloned().collect();
        if let Some(strength) = v {
            list.push(crate::state::LoraStrength { file, strength });
        }
        // In the model's order.
        list.sort_by_key(|x| loaded.iter().position(|(f, _)| *f == x.file));
        let model = model.clone();
        super::chat::set_meta(s, id, |m| m.loras = (!list.is_empty()).then_some(crate::state::ChatLoras { model, list }));
    }
    if chosen.iter().any(|x| loaded.iter().any(|(f, own)| *f == x.file && *own != x.strength)) {
        ui.label(w::muted(ui, shared::loras("differs")));
    }
}

/// A speak model's voices: `(id, language)` (host/API.md, `speak`).
pub fn voices(entry: &serde_json::Value) -> Vec<(String, String)> {
    entry["speak"]["voices"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|v| Some((v["id"].as_str()?.to_string(), v["language"].as_str().unwrap_or("en").to_string())))
        .collect()
}

/// Under Read aloud, as the web's voice drawer: a voice per language the
/// model reads, then the speed, typed "of 4".
fn voice_rows(ui: &mut Ui, s: &mut Session, entry: &serde_json::Value) {
    let all = voices(entry);
    let mut languages: Vec<String> = Vec::new();
    for (_, l) in &all {
        if !languages.contains(l) {
            languages.push(l.clone());
        }
    }
    let (chosen, speed) = {
        let st = s.store.state();
        (st.settings.voices.clone(), st.settings.speed)
    };
    for lang in &languages {
        let name = match lang.as_str() {
            "en" | "zh" => shared::voice(lang),
            _ => lang.as_str(),
        };
        let label = format!("{} · {name}", shared::voice("voice"));
        w::row(ui, &label, "", |ui| {
            let now = chosen.get(lang).cloned();
            w::combo(("voice", lang.as_str()))
                .width(234.0)
                .selected_text(RichText::new(now.clone().unwrap_or_else(|| shared::voice("default").to_string())).size(theme::META))
                .show_ui(ui, |ui| {
                    if now.is_none() {
                        let _ = ui.selectable_label(true, shared::voice("default"));
                    }
                    for (id, _) in all.iter().filter(|(_, l)| l == lang) {
                        if ui.selectable_label(now.as_deref() == Some(id), id).clicked() {
                            let (lang, id) = (lang.clone(), id.clone());
                            let _ = s.store.update(|st| st.settings.voices.insert(lang, id));
                        }
                    }
                });
        });
    }
    let typed = w::row(ui, shared::voice("speed"), "", |ui| {
        number_field(
            ui,
            &mut s.settings.typed,
            "speed",
            speed,
            Number { placeholder: "1", range: (0.25, 4.0), unit: shared::voice("of"), label: shared::voice("speed") },
        )
    });
    if let Some(v) = typed {
        let _ = s.store.update(|st| st.settings.speed = v);
    }
}

/// The LoRAs a chat model loads and their strengths (host/API.md, `loras`).
pub fn loaded_loras(entry: &serde_json::Value) -> Vec<(String, f32)> {
    entry["loras"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|l| Some((l["file"].as_str()?.to_string(), l["strength"].as_f64().unwrap_or(1.0) as f32)))
        .collect()
}

/// Draws the drawer while open. Returns true when Lock was pressed.
pub fn drawer(app: &mut App, ui: &mut Ui) -> bool {
    let c = w::p(ui);
    let folder = app.folder.display().to_string();
    let (rt, waker) = (&app.rt, app.waker.clone());
    let Some(s) = app.session.as_mut() else {
        return false;
    };
    if !s.settings.open {
        flush_system(s);
        return false;
    }
    let thread = s.settings.thread.clone();
    // Thread settings holds what a chat can set for its model: refusal ablation and LoRA strengths.
    let model =
        s.conversation().filter(|r| s.model_entry(r).is_some_and(|m| m["capabilities"]["ablate"] == true || !loaded_loras(m).is_empty()));
    if let Some(id) = &thread
        && (!matches!(&s.view, super::View::Chat(chat) if chat == id) || model.is_none())
    {
        s.settings.open = false;
        s.settings.thread = None;
        return false;
    }
    // Escape closes the innermost open surface (docs/ux.md §3): a dialog or menu first, then the drawer.
    let ctx = ui.ctx().clone();
    // Read before they are drawn, since each closes itself on the same key.
    let escape = ui.input(|i| i.key_pressed(egui::Key::Escape))
        && ctx.memory(|m| m.top_modal_layer().is_none())
        && !egui::Popup::is_any_open(&ctx)
        && s.viewer.is_none();
    let mut lock = false;
    egui::Panel::right("settings")
        .exact_size(440.0)
        .resizable(false)
        .frame(egui::Frame::new().fill(c.panel).stroke(egui::Stroke::new(1.0, c.line)).inner_margin(egui::Margin::symmetric(20, 14)))
        .show(ui, |ui| {
            ui.horizontal(|ui| {
                let title = if thread.is_some() { shared::ablation("thread") } else { "Settings" };
                ui.label(RichText::new(title).font(theme::semibold(theme::CHAT)));
                ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                    if w::icon_button(ui, "close", "Close").clicked() {
                        s.settings.open = false;
                    }
                });
            });
            ScrollArea::vertical().auto_shrink([false, false]).show(ui, |ui| {
                ui.add_space(8.0);
                w::eyebrow(ui, "Models");
                if let (Some(id), Some(model)) = (&thread, &model) {
                    let entry = s.model_entry(model).cloned().unwrap_or_default();
                    let set = s.store.state().chats.iter().find(|m| &m.id == id).is_some_and(|m| m.ablate.is_some() || m.loras.is_some());
                    if set && ui.link(shared::ablation("restore")).clicked() {
                        super::chat::set_meta(s, id, |m| {
                            m.ablate = None;
                            m.loras = None;
                        });
                    }
                    if entry["capabilities"]["ablate"] == true {
                        ablation(ui, s, model, Some(id));
                    }
                    let loaded = loaded_loras(&entry);
                    if !loaded.is_empty() {
                        lora_strengths(ui, s, id, model, &loaded);
                    }
                    return;
                }
                for key in TASKS {
                    let label = task_name(key);
                    let conversation = key == "conversation";
                    let cur = if conversation { s.conversation() } else { s.task(key) };
                    let tip = match key {
                        "conversation" => {
                            "The open chat's model and the model new chats start with; also writes the Translate view's translations"
                        }
                        "vision" => "Reads images and the crops of an image to translate",
                        "fast_images" | "quality_images" => "Recipe for new images",
                        "image_edits" => "Recipe for image edits",
                        "image_upscale" => "Recipe for the image tool's upscale",
                        "read_aloud" => "Text to speech",
                        _ => "Headless Koharu pipeline",
                    };
                    let saved = s.store.state().settings.task_names.get(key).cloned();
                    let picked = w::row(ui, label, tip, |ui| task_picker(ui, s, key, &cur, saved.as_ref()));
                    if conversation && let Some(model) = &model {
                        ablation(ui, s, model, None);
                    }
                    if conversation || key == "vision" {
                        s.retention_notice(ui, cur.as_ref());
                    }
                    if key == "read_aloud"
                        && let Some(entry) = cur.as_ref().and_then(|r| s.model_entry(r)).cloned()
                    {
                        voice_rows(ui, s, &entry);
                    }
                    let Some(p) = picked else { continue };
                    if conversation {
                        s.set_conversation(p);
                    } else {
                        let _ = s.store.update(|st| {
                            // A voice is the model's own: another model starts from its defaults.
                            if key == "read_aloud" {
                                st.settings.voices.clear();
                                st.settings.speed = None;
                            }
                            match p {
                                Some((r, name)) => {
                                    st.settings.tasks.insert(key.to_string(), r);
                                    st.settings.task_names.insert(key.to_string(), name);
                                }
                                None => {
                                    st.settings.tasks.remove(key);
                                    st.settings.task_names.remove(key);
                                }
                            }
                        });
                    }
                }
                // The system prompt each new chat starts with; a chat's own is under its Chat actions.
                let mut system = s.settings.system_draft.clone().unwrap_or_else(|| s.store.state().settings.system_prompt.clone());
                ui.add_space(6.0);
                ui.label(RichText::new("System prompt").size(theme::BODY))
                    .on_hover_text("New chats start with this system prompt. Chat actions → System prompt… changes one chat's.");
                let r = ui.add(
                    egui::TextEdit::multiline(&mut system)
                        .id_salt("default-system")
                        .desired_rows(3)
                        // Ends where the pickers above end.
                        .desired_width(ui.available_width() - 6.0)
                        .hint_text("None"),
                );
                if r.changed() {
                    s.settings.system_draft = Some(system);
                }
                if !r.has_focus() {
                    flush_system(s);
                }
                ui.add_space(14.0);
                w::eyebrow(ui, "Hosts");
                let mut fps: Vec<String> = s.hosts.keys().cloned().collect();
                fps.sort_by_key(|f| s.host_name(f));
                if fps.is_empty() {
                    ui.label(w::muted(ui, "No paired host."));
                }
                for fp in &fps {
                    let (name, addresses, status) = {
                        let h = &s.hosts[fp];
                        (h.host.pin.name.clone(), h.host.pin.addresses.join(", "), h.status.clone())
                    };
                    let mut refresh = false;
                    ui.horizontal(|ui| {
                        ui.vertical(|ui| {
                            ui.label(RichText::new(&name).size(theme::BODY));
                            ui.label(w::mono(ui, &addresses).color(c.muted));
                        });
                        ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                            let more = w::icon_button(ui, "more", "More");
                            egui::Popup::menu(&more).show(|ui| {
                                if ui.button("Read its models").clicked() {
                                    refresh = true;
                                }
                                if ui.button(shared::pairing("pairAgain")).clicked() {
                                    let pin = &s.hosts[fp].host.pin;
                                    s.settings.pair = Some(PairForm::new(pin.addresses.join("\n"), Some((fp.clone(), pin.name.clone()))));
                                }
                                if ui.button(RichText::new("Unpair…").color(c.danger)).clicked() {
                                    s.settings.unpair = Some(fp.clone());
                                }
                            });
                            let (dot, word, tip) = host_state(&status);
                            ui.allocate_ui_with_layout(egui::vec2(110.0, theme::TAP.1), Layout::left_to_right(Align::Center), |ui| {
                                w::status(ui, dot, word)
                            })
                            .response
                            .on_hover_text(tip);
                        });
                    });
                    if refresh {
                        super::refresh(rt, &waker, s, fp);
                    }
                }
                let mut dismiss = None;
                for (i, name) in s.settings.still_paired.iter().enumerate() {
                    ui.horizontal_top(|ui| {
                        let text = format!("Unpaired {name}, but the host still lists this client. Revoke it on the host's dashboard.");
                        // Leaves room for Dismiss, so the line wraps inside the drawer.
                        ui.allocate_ui(egui::vec2(ui.available_width() - theme::TAP.1, 0.0), |ui| {
                            ui.add(egui::Label::new(RichText::new(text).color(c.warn)).wrap());
                        });
                        if w::icon_button_sm(ui, "close", "Dismiss").clicked() {
                            dismiss = Some(i);
                        }
                    });
                }
                if let Some(i) = dismiss {
                    s.settings.still_paired.remove(i);
                }
                if w::secondary(ui, Some("plus"), "Pair host…", true).clicked() {
                    s.settings.pair = Some(PairForm::new(String::new(), None));
                }
                ui.add_space(14.0);
                w::eyebrow(ui, "Commands");
                let cur = s.store.state().settings.run_approval;
                w::row(ui, "Run approval", "Ask: a card before each command. Allow: commands run without a card.", |ui| {
                    if let Some(i) = w::segmented(ui, &["Ask", "Allow"], usize::from(cur == RunApproval::Allow)) {
                        let a = if i == 1 { RunApproval::Allow } else { RunApproval::Ask };
                        let _ = s.store.update(|st| st.settings.run_approval = a);
                    }
                });
                match s.commands {
                    Commands::Work => {}
                    Commands::NoNamespaces => {
                        ui.label(w::muted(ui, "Commands off: this system refuses the sandbox's namespaces."));
                    }
                    Commands::NoLandlock => {
                        ui.label(w::muted(ui, "Commands off: the sandbox needs Linux 6.7 or later with Landlock enabled."));
                    }
                }
                ui.add_space(14.0);
                w::eyebrow(ui, "Folder");
                ui.add(egui::Label::new(w::mono(ui, &folder)).wrap());
                ui.horizontal(|ui| {
                    if w::secondary(ui, None, "Change passphrase…", true).clicked() {
                        s.settings.pass = Some(PassForm::default());
                    }
                    if w::secondary(ui, Some("lock"), "Lock", true)
                        .on_hover_text("Closes the store until the passphrase is typed again")
                        .clicked()
                    {
                        lock = true;
                    }
                });
            });
        });
    dialogs(s, rt, &waker, ui);
    // Closed once drawn, so a number being typed is saved as it loses the focus.
    if escape {
        s.settings.open = false;
    }
    lock
}

fn dialogs(s: &mut Session, rt: &tokio::runtime::Runtime, waker: &Waker, ui: &mut Ui) {
    let c = w::p(ui);
    if let Some(f) = s.settings.pair.as_mut() {
        let mut close = false;
        let mut go = false;
        let models = f.done.as_ref().and_then(|fp| s.hosts.get(fp)).map(|h| h.models.len() + h.recipes.len());
        w::modal(ui, "pair").show(ui.ctx(), |ui| {
            ui.set_width(420.0);
            let heading = match &f.again {
                Some((_, name)) => format!("Pair {name} again"),
                None => "Pair host".into(),
            };
            w::heading(ui, &heading, theme::CHAT);
            let list = host::addresses(&f.addresses);
            ui.add_enabled_ui(!f.busy && f.done.is_none(), |ui| {
                if f.again.is_some() {
                    ui.add(egui::Label::new(w::mono(ui, list.join(" · ")).color(c.muted)).wrap());
                    ui.label(w::muted(ui, "Pairing again reconnects existing chats and tasks to this host."));
                } else {
                    ui.label(w::muted(ui, shared::pairing("addresses")));
                    let r = ui.add(
                        egui::TextEdit::multiline(&mut f.addresses)
                            .hint_text(w::mono(ui, "192.168.1.40\nblackwell.tailnet.ts.net").color(c.muted))
                            .font(egui::FontId::monospace(theme::BODY))
                            .desired_rows(3)
                            // Ends where the fields under it end.
                            .desired_width(400.0),
                    );
                    w::autofocus(ui, &r);
                }
                ui.label(w::muted(ui, shared::pairing("code")));
                let r = w::field(ui, &mut f.code, "From the host's dashboard", false, 420.0);
                if f.again.is_some() {
                    w::autofocus(ui, &r);
                }
                if f.again.is_none() {
                    ui.label(w::muted(ui, "Name on the host"));
                    w::field(ui, &mut f.name, "", false, 420.0);
                }
            });
            if let Some(e) = &f.error {
                w::error(ui, e);
            }
            if let Some(fp) = &f.done {
                ui.add_space(10.0);
                w::eyebrow(ui, shared::pairing("fingerprint"));
                ui.add(egui::Label::new(w::mono(ui, fp)).wrap());
                if let Some(n) = models {
                    ui.label(w::muted(ui, if n == 1 { "1 model".to_string() } else { format!("{n} models") }));
                }
                w::actions(ui, |ui| {
                    if w::primary(ui, "Done", true).clicked() {
                        close = true;
                    }
                });
            } else {
                w::actions(ui, |ui| {
                    let ok = !f.busy && !list.is_empty() && crate::pairing::normalise_code(&f.code).is_some() && !f.name.trim().is_empty();
                    if w::primary(ui, if f.busy { "Pairing…" } else { shared::pairing("pair") }, ok).clicked() {
                        go = true;
                    }
                    if w::cancel(ui) {
                        close = true;
                    }
                });
            }
        });
        if go {
            s.settings.pairings += 1;
            f.asked = s.settings.pairings;
            f.busy = true;
            f.error = None;
            let (asked, epoch) = (f.asked, s.epoch);
            let (id, list, code, name) = (s.id.clone(), host::addresses(&f.addresses), f.code.clone(), f.name.trim().to_string());
            let waker = waker.clone();
            rt.spawn(async move {
                let r = host::pair(&id, &list, &code, &name).await.map_err(|e| e.to_string());
                waker.send(Msg::Job(epoch, Box::new(Msg::Paired(asked, r))));
            });
        }
        if close {
            s.settings.pair = None;
        }
    }
    if let Some(f) = s.settings.pass.as_mut() {
        let mut close = false;
        let mut go = false;
        w::modal(ui, "passphrase").show(ui.ctx(), |ui| {
            ui.set_width(380.0);
            w::heading(ui, "Change passphrase", theme::CHAT);
            for (label, v) in [("Current", &mut f.current), ("New", &mut f.new), ("Repeat", &mut f.repeat)] {
                ui.label(w::muted(ui, label));
                w::field(ui, v, "", true, 380.0);
            }
            w::mismatch(ui, &f.new, &f.repeat);
            if let Some(e) = &f.error {
                w::error(ui, e);
            }
            w::actions(ui, |ui| {
                let ok = !f.busy && !f.current.is_empty() && !f.new.is_empty() && f.new == f.repeat;
                if w::primary(ui, if f.busy { "Changing…" } else { "Change" }, ok).clicked() {
                    go = true;
                }
                if w::cancel(ui) {
                    close = true;
                }
            });
        });
        if go {
            f.busy = true;
            f.error = None;
            let (cur, new) = (zeroize::Zeroizing::new(std::mem::take(&mut f.current)), zeroize::Zeroizing::new(std::mem::take(&mut f.new)));
            zeroize::Zeroize::zeroize(&mut f.repeat);
            let (store, waker) = (s.store.clone(), waker.clone());
            std::thread::spawn(move || {
                let r = store.vault.change_passphrase(&cur, &new).map_err(|e| e.to_string());
                waker.send(Msg::PassChanged(r));
            });
        }
        if close {
            s.settings.pass = None;
        }
    }
    if let Some(fp) = s.settings.unpair.clone() {
        let mut done = None;
        w::modal(ui, "unpair").show(ui.ctx(), |ui| {
            ui.set_width(380.0);
            w::heading(ui, &format!("Unpair {}?", s.host_name(&fp)), theme::CHAT);
            ui.label(w::muted(ui, "Pairing again needs a new code."));
            w::actions(ui, |ui| {
                let b = egui::Button::new(RichText::new("Unpair").color(c.panel).font(theme::semibold(theme::BODY)))
                    .stroke(egui::Stroke::NONE)
                    .fill(c.danger)
                    .min_size(egui::vec2(0.0, theme::TAP.1));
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
                if let Some(h) = s.hosts.remove(&fp) {
                    // The pin is forgotten even if the host can't be reached.
                    unpair(rt, waker, h.host);
                }
                let _ = s.store.update(|st| {
                    st.hosts.retain(|h| h.fingerprint != fp);
                    st.settings.tasks.retain(|_, r| r.host != fp);
                    let tasks = st.settings.tasks.clone();
                    st.settings.task_names.retain(|k, _| tasks.contains_key(k));
                });
            }
            s.settings.unpair = None;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A pairing cancelled while it ran doesn't take the place of the host
    /// another form is pairing again, and is undone at its host.
    #[test]
    fn a_cancelled_pairings_answer_changes_no_other_host() {
        let rt = tokio::runtime::Runtime::new().unwrap();
        let (_dir, mut s, waker, rx) = crate::ui::tests::session(&rt);
        let pin = |fp: &str| Pin { fingerprint: fp.into(), name: fp.into(), addresses: vec!["127.0.0.1:1".into()] };
        s.store.save_pin(&pin("b"), None).unwrap();
        s.hosts.insert("b".into(), HostView { host: Host::new(&s.id, pin("b")).unwrap(), status: None, models: vec![], recipes: vec![] });
        // Pairing 1 was cancelled; pairing 2 is Pair again… on host b.
        let mut form = PairForm::new(String::new(), Some(("b".into(), "b".into())));
        (form.asked, form.busy) = (2, true);
        s.settings.pair = Some(form);
        paired(&mut s, &rt, &waker, 1, Ok(pin("a")));
        assert_eq!(s.store.state().hosts, [pin("b")]);
        assert!(s.settings.pair.as_ref().is_some_and(|f| f.busy && f.done.is_none()));
        let told = rx.recv_timeout(std::time::Duration::from_secs(20)).unwrap();
        assert!(matches!(told, Msg::StillPaired(name) if name == "a"));
        paired(&mut s, &rt, &waker, 2, Ok(pin("c")));
        assert_eq!(s.store.state().hosts, [pin("c")]);
    }

    /// A host at work on an update says so, not Paused, and one that only
    /// fetches new engines still serves.
    #[test]
    fn an_updating_host_shows_its_step() {
        use serde_json::json;
        let state = |v| {
            let (_, word, tip) = host_state(&Some(Ok(v)));
            (word, tip)
        };
        let step = |update| state(json!({ "state": "paused", "update": update }));
        assert_eq!(step(json!({ "state": "building", "tag": "main" })), ("Building", "Updating to the latest merge".into()));
        assert_eq!(step(json!({ "state": "draining", "tag": "update/2026-12-26" })), ("Draining", "Updating to update/2026-12-26".into()));
        assert_eq!(step(json!({ "state": "building", "models": "/data" })).0, "Changing folders");
        assert_eq!(step(json!({ "state": "building", "engines": ["kokoro"] })).0, "Changing engines");
        assert_eq!(step(json!({ "state": "failed", "tag": "main" })).0, "Paused");
        let fetching = json!({ "state": "running", "update": { "state": "downloading", "engines": ["kokoro"] } });
        assert_eq!(state(fetching).0, "Online");
    }

    /// Escape closes the drawer and saves the number being typed in it.
    #[test]
    fn escape_saves_the_number_being_typed() {
        use egui::{Event, Key, Modifiers, RawInput};
        let rt = tokio::runtime::Runtime::new().unwrap();
        let (dir, mut s, waker, rx) = crate::ui::tests::session(&rt);
        let crate::ui::View::Chat(id) = s.view.clone() else { panic!("a chat") };
        let pin = Pin { fingerprint: "fp".into(), name: "Studio".into(), addresses: vec!["127.0.0.1:1".into()] };
        let host = Host::new(&s.id, pin).unwrap();
        let models =
            vec![serde_json::json!({ "id": "m", "kind": "chat", "capabilities": {}, "loras": [{ "file": "a.gguf", "strength": 1.0 }] })];
        s.hosts.insert("fp".into(), HostView { host, status: None, models, recipes: vec![] });
        crate::ui::chat::set_meta(&s, &id, |m| m.model = Some(ModelRef { host: "fp".into(), model: "m".into() }));
        (s.settings.open, s.settings.thread) = (true, Some(id.clone()));
        let mut app = App {
            folder: dir.path().into(),
            rt,
            rx,
            waker,
            landlock_off: false,
            gate: Default::default(),
            session: Some(s),
            asked: std::time::Instant::now(),
        };
        let ctx = egui::Context::default();
        crate::theme::install(&ctx);
        egui_extras::install_image_loaders(&ctx);
        let frame = |app: &mut App, events: Vec<Event>| {
            let screen_rect = Some(egui::Rect::from_min_size(egui::Pos2::ZERO, egui::vec2(1200.0, 800.0)));
            ctx.run_ui(RawInput { events, screen_rect, ..Default::default() }, |ui| {
                drawer(app, ui);
            })
            .textures_delta
            .clear();
            ctx.text_edit_focused()
        };
        let press = |key| vec![Event::Key { key, physical_key: None, pressed: true, repeat: false, modifiers: Modifiers::NONE }];
        assert!((0..20).any(|_| frame(&mut app, press(Key::Tab))), "the strength's field takes the focus");
        frame(&mut app, vec![Event::Text("0.5".into())]);
        frame(&mut app, press(Key::Escape));
        let s = app.session.as_ref().unwrap();
        assert!(!s.settings.open);
        let state = s.store.state();
        let loras = state.chats.iter().find(|m| m.id == id).unwrap().loras.as_ref().expect("saved");
        assert_eq!(loras.list[0].strength, 0.5);
    }
}
