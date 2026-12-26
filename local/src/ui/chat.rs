//! A chat: the web's conversation and message box. The header has the
//! title, the model picker and the thinking level; tool calls fold to one
//! line each; a `run` that asks shows the approval card.

use std::sync::Arc;

use egui::{Align, Layout, RichText, ScrollArea, Ui, vec2};
use serde_json::Value;
use tokio::sync::oneshot;

use super::{Msg, Session, View, Waker, is_chat, widgets as w};
use crate::agent::{self, Call, Event, Record, Turn};
use crate::shared;
use crate::state::{ChatMeta, Store, now};
use crate::theme;
use crate::tools::Tools;

/// What a select adds around its text: padding and the down icon.
const PICKER_FRAME: f32 = 40.0;

pub struct Live {
    /// The reply so far: wiped when it goes, as a sealed record's text is.
    pub text: zeroize::Zeroizing<String>,
    pub thinking: zeroize::Zeroizing<String>,
    pub task: tokio::task::JoinHandle<()>,
    /// Ends the turn, which saves what came and says `Done`; none once pressed.
    pub stop: Option<oneshot::Sender<()>>,
    /// The turn ended in an error.
    pub failed: bool,
    pub ask: Option<(String, oneshot::Sender<bool>)>,
    pub progress: Option<f64>,
    /// The model request the reply waits on, while one runs.
    pub call: Option<Call>,
}

#[derive(Default)]
pub struct ChatView {
    pub records: Vec<Record>,
    pub loaded: bool,
    pub live: Option<Live>,
    pub input: String,
    pub attach: Vec<String>,
    pub error: Option<String>,
    /// Tokens the last call used, prompt and reply together: the context's fill.
    pub used: Option<u64>,
    /// Bytes of text added since that call: tool results and messages it didn't count.
    pub added: usize,
    /// Follow-ups written while a reply runs, their text and pictures: sent
    /// one per turn when it ends, or back in the box when Stop, an error or
    /// a full context ends that.
    pub queued: Vec<(String, Vec<String>)>,
    /// The operator's message being edited: its record's index and the text.
    pub editing: Option<(usize, String)>,
    /// The message box's height last frame, kept clear below the messages.
    pub composer_h: f32,
    /// Each record's drawn height and the column width and scale it was drawn at:
    /// a record out of sight takes its space without being laid out again.
    pub heights: Vec<Option<(f32, f32, f32)>>,
}

impl ChatView {
    /// Tokens the chat holds: the last call's count and about what was added since.
    fn fill(&self) -> Option<u64> {
        self.used.map(|u| u + agent::tokens_in(self.added))
    }
}

pub fn new_chat(s: &mut Session) {
    let id = crate::store::Vault::new_id();
    let model = s.task("conversation");
    let system = s.store.state().settings.system_prompt.clone();
    let meta = ChatMeta { id: id.clone(), title: UNNAMED.into(), model, system, effort: None, ablate: None, loras: None, updated: now() };
    let _ = s.store.update(|st| st.chats.insert(0, meta));
    s.view = View::Chat(id);
    s.viewer = None;
}

/// Attaches store pictures to the newest chat (a new one if there is none)
/// and opens it, as the web's Attach to message does.
pub fn attach(s: &mut Session, paths: Vec<String>) {
    let id = match &s.view {
        View::Chat(id) => Some(id.clone()),
        _ => s.store.state().chats.first().map(|c| c.id.clone()),
    };
    let id = match id {
        Some(id) => id,
        None => {
            new_chat(s);
            let View::Chat(id) = s.view.clone() else { return };
            id
        }
    };
    let v = s.chats.entry(id.clone()).or_default();
    for p in paths {
        if !v.attach.contains(&p) {
            v.attach.push(p);
        }
    }
    s.view = View::Chat(id);
    s.viewer = None;
}

pub fn delete(s: &mut Session, rt: &tokio::runtime::Runtime, id: &str) {
    let open = matches!(&s.view, View::Chat(v) if v == id);
    let live = s.chats.remove(id).and_then(|v| v.live);
    if let Some(r) = s.reading.take_if(|r| r.chat == id) {
        r.task.abort();
    }
    let _ = s.store.vault.delete_chat(id);
    let _ = s.store.update(|st| st.chats.retain(|m| m.id != id));
    let hosts: Vec<_> = s.hosts.values().map(|h| h.host.clone()).collect();
    let (store, id) = (s.store.clone(), id.to_string());
    rt.spawn(async move {
        // A reply being saved just now would make the chat's file again.
        if let Some(l) = live {
            l.task.abort();
            let _ = l.task.await;
            let _ = store.vault.delete_chat(&id);
        }
        drop(store);
        // The host lets go of what it cached of the chat.
        futures::future::join_all(hosts.iter().map(|h| h.forget())).await;
    });
    // Only the deleted chat's view gives way to another chat.
    if open {
        let next = s.store.state().chats.first().map(|c| c.id.clone());
        match next {
            Some(n) => s.view = View::Chat(n),
            None => new_chat(s),
        }
    }
}

pub fn event(s: &mut Session, rt: &tokio::runtime::Runtime, waker: &Waker, id: &str, e: Event) {
    let Some(v) = s.chats.get_mut(id) else { return };
    match e {
        Event::Text(t) => {
            if let Some(l) = v.live.as_mut() {
                l.text.push_str(&t);
            }
        }
        Event::Thinking(t) => {
            if let Some(l) = v.live.as_mut() {
                l.thinking.push_str(&t);
            }
        }
        Event::Saved(r) => {
            if r.role() == "assistant"
                && let Some(l) = v.live.as_mut()
            {
                l.text.clear();
                l.thinking.clear();
            }
            // The answer itself is in the call's own count.
            if r.role() != "assistant" {
                v.added += r.text().len();
            }
            v.records.push(r);
        }
        Event::Ask { command, answer } => {
            if let Some(l) = v.live.as_mut() {
                l.ask = Some((command, answer));
            }
        }
        Event::Progress(p) => {
            if let Some(l) = v.live.as_mut() {
                l.progress = p;
            }
        }
        Event::Call(c) => {
            if let Some(l) = v.live.as_mut() {
                l.call = c;
            }
        }
        Event::Usage { prompt, completion } => {
            v.used = Some(prompt + completion);
            v.added = 0;
        }
        Event::Listed => {
            // Stop came first: nothing starts.
            if v.live.take().is_some_and(|l| l.stop.is_some()) {
                begin(s, rt, waker, id, true);
            } else {
                next(s, rt, waker, id);
            }
        }
        Event::Done => {
            if v.live.take().is_some_and(|l| l.failed) {
                unqueue(v);
            }
            next(s, rt, waker, id);
        }
        Event::Error(e) => {
            v.error = Some(e);
            if let Some(l) = v.live.as_mut() {
                l.failed = true;
            }
        }
    }
}

/// Sends the first follow-up that waited behind the reply, on screen or not.
fn next(s: &mut Session, rt: &tokio::runtime::Runtime, waker: &Waker, id: &str) {
    let full = context_full(s, id);
    let Some(v) = s.chats.get_mut(id).filter(|v| !v.queued.is_empty()) else { return };
    if full {
        v.error = Some(agent::CONTEXT_FULL.into());
        unqueue(v);
        return;
    }
    let (text, images) = v.queued.remove(0);
    send(s, rt, waker, id, text, images);
}

/// Puts the follow-ups back into the message box, before what is typed there,
/// their pictures before any attached since.
fn unqueue(v: &mut ChatView) {
    if v.queued.is_empty() {
        return;
    }
    let (mut back, mut pictures): (Vec<String>, Vec<String>) = (Vec::new(), Vec::new());
    for (t, p) in std::mem::take(&mut v.queued) {
        back.push(t);
        pictures.extend(p);
    }
    if !v.input.trim().is_empty() {
        back.push(std::mem::take(&mut v.input));
    }
    v.input = back.join("\n\n");
    pictures.retain(|p| !v.attach.contains(p));
    pictures.append(&mut v.attach);
    v.attach = pictures;
}

/// The context length of the chat's model, where its host says.
fn window(s: &Session, id: &str) -> Option<u64> {
    let model = meta(s, id)?.model.or_else(|| s.task("conversation"))?;
    s.model_entry(&model)?["contextLength"].as_u64().filter(|w| *w > 0)
}

/// A chat near its model's context would be refused.
fn context_full(s: &Session, id: &str) -> bool {
    let used = s.chats.get(id).and_then(ChatView::fill);
    matches!((used, window(s, id)), (Some(used), Some(win)) if agent::full(used, win))
}

fn meta(s: &Session, id: &str) -> Option<ChatMeta> {
    s.store.state().chats.iter().find(|m| m.id == id).cloned()
}

pub(super) fn set_meta(s: &Session, id: &str, f: impl FnOnce(&mut ChatMeta)) {
    let _ = s.store.update(|st| {
        if let Some(m) = st.chats.iter_mut().find(|m| m.id == id) {
            f(m);
        }
    });
}

const UNNAMED: &str = "New chat";

/// The title a chat takes from its first message.
fn title_of(text: &str) -> String {
    let t: String = text.lines().next().unwrap_or("").chars().take(48).collect();
    if t.is_empty() { UNNAMED.into() } else { t }
}

/// Sends `text` as the operator's next message, with the pictures attached.
fn send(s: &mut Session, rt: &tokio::runtime::Runtime, waker: &Waker, id: &str, text: String, images: Vec<String>) {
    let Some(v) = s.chats.get_mut(id) else { return };
    let rec = Record::user(&text, images);
    if let Err(e) = s.store.vault.append_chat(id, &rec) {
        v.error = Some(e.to_string());
        // Not sent: its text and pictures go back to the box.
        v.queued.insert(0, (text, rec.images.clone()));
        unqueue(v);
        return;
    }
    v.added += rec.text().len();
    v.records.push(rec);
    let first = v.records.iter().filter(|r| r.role() == "user").count() == 1;
    if first {
        // A name the operator chose stays.
        set_meta(s, id, |m| {
            if m.title == UNNAMED {
                m.title = title_of(&text);
            }
        });
    }
    start(s, rt, waker, id);
}

/// Runs `turn` as the chat's reply; Stop ends it through what it is given.
fn go_live<F>(s: &mut Session, rt: &tokio::runtime::Runtime, id: &str, turn: impl FnOnce(oneshot::Receiver<()>) -> F)
where
    F: std::future::Future<Output = ()> + Send + 'static,
{
    let Some(v) = s.chats.get_mut(id) else { return };
    v.error = None;
    let (stop, stopped) = oneshot::channel();
    v.live = Some(Live {
        text: Default::default(),
        thinking: Default::default(),
        task: rt.spawn(turn(stopped)),
        stop: Some(stop),
        failed: false,
        ask: None,
        progress: None,
        call: None,
    });
}

/// Answers the chat as it stands, which ends with the operator's message.
fn start(s: &mut Session, rt: &tokio::runtime::Runtime, waker: &Waker, id: &str) {
    begin(s, rt, waker, id, false);
}

/// `listed`: the host has just been asked for its models.
fn begin(s: &mut Session, rt: &tokio::runtime::Runtime, waker: &Waker, id: &str, listed: bool) {
    let Some(m) = meta(s, id) else { return };
    let fail = |s: &mut Session, e: &str| {
        if let Some(v) = s.chats.get_mut(id) {
            v.error = Some(e.into());
            unqueue(v);
        }
    };
    // A chat without its own model uses the Conversation model.
    let Some(model) = m.model.clone().or_else(|| s.task("conversation")) else {
        return fail(s, "No Conversation model. Pick one in the header or in Settings → Models.");
    };
    let Some(h) = s.hosts.get(&model.host) else {
        return fail(s, "The chat's host isn't paired.");
    };
    let Some(entry) = s.model_entry(&model).cloned() else {
        if listed {
            return fail(s, "The chat's model isn't on its host now. Pick another in the header.");
        }
        // The host was off when it was last asked. What the model takes (tools,
        // pictures, thinking) isn't known, so ask before sending without them.
        let (host, waker, cid) = (h.host.clone(), waker.clone(), id.to_string());
        return go_live(s, rt, id, |stop| async move {
            let say = |e| waker.send(Msg::Chat(cid.clone(), e));
            let r = tokio::select! {
                r = host.models() => r,
                () = agent::stopped(stop) => return say(Event::Done),
            };
            match r {
                Ok(list) => {
                    waker.send(Msg::Models(host.pin.fingerprint.clone(), Ok(list)));
                    say(Event::Listed);
                }
                Err(e) => {
                    say(Event::Error(e.to_string()));
                    say(Event::Done);
                }
            }
        });
    };
    let caps = &entry["capabilities"];
    let levels = thinking_levels(Some(&entry));
    // Nobody chose a level: the web's default, medium, or the model's switch on.
    let chosen = m.effort.clone().map(|e| if e == "none" { "off".to_string() } else { e });
    let effort = chosen.or_else(|| default_level(&levels)).and_then(|l| effort_word(&l));
    let turn = Turn {
        chat: id.to_string(),
        host: h.host.clone(),
        model: model.model.clone(),
        system: m.system.clone(),
        effort,
        ablate: (caps["ablate"] == true).then(|| m.ablate.unwrap_or_else(|| !s.store.state().settings.ablation_off.contains(&model))),
        tools: caps["tools"].as_bool().unwrap_or(false),
        vision: caps["vision"].as_bool().unwrap_or(false),
        window: window(s, id),
        llama: entry["server"] == "llamacpp" && entry["engine"].is_null(),
        parallel: entry["parallel"].as_u64().unwrap_or(1) as usize,
        opens_thinking: caps["opensThinking"].as_bool().unwrap_or(false),
        loras: chat_loras(&m, &model, &entry),
    };
    let st = s.store.state();
    let tools = Tools {
        store: s.store.clone(),
        hosts: s.hosts.iter().map(|(k, v)| (k.clone(), v.host.clone())).collect(),
        approval: st.settings.run_approval,
        can_run: s.commands == crate::sandbox::Commands::Work,
        fast_images: st.settings.tasks.get("fast_images").cloned(),
        quality_images: st.settings.tasks.get("quality_images").cloned(),
        image_edits: st.settings.tasks.get("image_edits").cloned(),
        image_upscale: st.settings.tasks.get("image_upscale").cloned(),
        image_translation: st.settings.tasks.get("image_translation").cloned(),
        vision: st.settings.tasks.get("vision").cloned(),
        sees: turn.vision,
        result_max: crate::tools::result_max(turn.window),
        vision_how: st
            .settings
            .tasks
            .get("vision")
            .map(|r| agent::Plain::of(s.model_entry(r), r, &st.settings.ablation_off))
            .unwrap_or_default(),
    };
    drop(st);
    let Some(records) = s.chats.get(id).map(|v| v.records.clone()) else { return };
    let (store, waker, cid) = (s.store.clone(), waker.clone(), id.to_string());
    go_live(s, rt, id, |stop| agent::run(turn, store, records, tools, stop, move |e| waker.send(Msg::Chat(cid.clone(), e))));
    set_meta(s, id, |m| m.updated = now());
    // Newest first.
    let _ = s.store.update(|st| st.chats.sort_by_key(|b| std::cmp::Reverse(b.updated)));
}

/// Keeps the chat's first `keep` records, in the store and in view; not
/// under a reply that still adds to them.
fn truncate(s: &mut Session, id: &str, keep: usize) -> bool {
    let Some(v) = s.chats.get_mut(id).filter(|v| v.live.is_none()) else { return false };
    if let Err(e) = s.store.vault.truncate_chat(id, keep) {
        v.error = Some(e.to_string());
        return false;
    }
    v.records.truncate(keep);
    v.heights.truncate(keep);
    v.editing.take_if(|(at, _)| *at >= keep);
    v.used = None;
    v.added = 0;
    if let Some(r) = s.reading.take_if(|r| r.chat == id && r.at >= keep) {
        r.task.abort();
    }
    true
}

/// Regenerate: the reply to the operator's message at `user` is answered again.
fn regenerate(s: &mut Session, rt: &tokio::runtime::Runtime, waker: &Waker, id: &str, user: usize) {
    if truncate(s, id, user + 1) {
        start(s, rt, waker, id);
    }
}

/// Edit: the operator's message at `at` is replaced by `text` and answered.
fn resend(s: &mut Session, rt: &tokio::runtime::Runtime, waker: &Waker, id: &str, at: usize, text: String) {
    let Some(v) = s.chats.get(id) else { return };
    let first = !v.records.iter().take(at).any(|r| r.role() == "user");
    let (old, images) = v.records.get(at).map(|r| (title_of(r.text()), r.images.clone())).unwrap_or_default();
    if truncate(s, id, at) {
        if first {
            // The title made from the old text is made again from the new one.
            set_meta(s, id, |m| {
                if m.title == old {
                    m.title = UNNAMED.into();
                }
            });
        }
        send(s, rt, waker, id, text, images);
    }
}

/// Stops the answer; its turn saves what came, marked as stopped, and ends.
fn stop(s: &mut Session, id: &str) {
    let Some(v) = s.chats.get_mut(id) else { return };
    let Some(l) = v.live.as_mut() else { return };
    if let Some(stop) = l.stop.take() {
        let _ = stop.send(());
        l.ask = None;
        unqueue(v);
    }
}

fn thinking_levels(entry: Option<&Value>) -> Vec<String> {
    entry
        .and_then(|e| e["capabilities"]["reasoning"].as_array())
        .map(|a| a.iter().filter_map(|x| x.as_str().map(str::to_string)).collect())
        .unwrap_or_default()
}

/// The level a chat thinks at when nobody chose one: the web's default
/// (medium), or on for a model with only a switch.
fn default_level(levels: &[String]) -> Option<String> {
    ["medium", "on"].iter().find(|l| levels.iter().any(|x| x == *l)).map(|l| l.to_string()).or_else(|| levels.last().cloned())
}

/// A level by the name the model is given it under (its `efforts`), as the web names it: "High", "Max", "On".
fn level_name(entry: Option<&Value>, level: &str) -> String {
    let word = entry.and_then(|e| e["capabilities"]["efforts"][level].as_str()).unwrap_or(level);
    let mut c = word.chars();
    c.next().map(|f| f.to_uppercase().collect::<String>() + c.as_str()).unwrap_or_default()
}

/// The word sent as `reasoning_effort` for a level, or none for the switch's on.
fn effort_word(level: &str) -> Option<String> {
    match level {
        "off" => Some("none".into()),
        "on" => None,
        l => Some(l.to_string()),
    }
}

pub fn ui(s: &mut Session, rt: &tokio::runtime::Runtime, waker: &Waker, ui: &mut Ui, id: &str) {
    let c = w::p(ui);
    let Some(m) = meta(s, id) else { return };
    let v = s.chats.entry(id.to_string()).or_default();
    if !v.loaded {
        match s.store.vault.read_chat::<Record>(id) {
            Ok(r) => {
                v.records = r;
                if s.store.vault.cut_short(id).unwrap_or(false) {
                    v.error = Some("The end of this chat wasn't saved whole and is left out. Sending a message will remove it.".into());
                }
            }
            Err(e) => v.error = Some(e.to_string()),
        }
        v.loaded = true;
    }

    // Header: title, model, thinking.
    egui::Frame::new().inner_margin(egui::Margin::symmetric(24, 10)).show(ui, |ui| {
        ui.horizontal(|ui| {
            // Every view's header is one control tall, so titles line up.
            ui.set_min_height(theme::TAP.1);
            ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                // Chat actions, as the web's Thread actions: the same as the sidebar row's right-click.
                let current = s.conversation();
                let entry = current.as_ref().and_then(|r| s.model_entry(r)).cloned();
                let more = w::icon_button(ui, "more", "Chat actions");
                egui::Popup::menu(&more).show(|ui| {
                    if ui.button("Rename…").clicked() {
                        s.rename = Some((id.to_string(), m.title.clone()));
                    }
                    if entry.as_ref().is_some_and(|m| m["capabilities"]["ablate"] == true || !super::settings::loaded_loras(m).is_empty())
                        && ui.button(crate::shared::ablation("thread")).clicked()
                    {
                        s.settings.thread = Some(id.to_owned());
                        s.settings.open = true;
                    }
                    if ui.button("System prompt…").clicked() {
                        s.system_prompt = Some((id.to_string(), m.system.clone()));
                    }
                    if ui.button(RichText::new("Delete…").color(w::p(ui).danger)).clicked() {
                        s.delete_chat = Some(id.to_string());
                    }
                });
                let levels = thinking_levels(entry.as_ref());
                if !levels.is_empty() {
                    let cur = m.effort.clone().map(|e| if e == "none" { "off".to_string() } else { e });
                    let default = match default_level(&levels) {
                        Some(l) => crate::shared::thinking_default(&level_name(entry.as_ref(), &l)),
                        None => "Default".into(),
                    };
                    let shown = cur.as_deref().map(|l| level_name(entry.as_ref(), l)).unwrap_or_else(|| default.clone());
                    w::combo(("effort", id))
                        .selected_text(RichText::new(format!("Thinking: {shown}")).size(theme::META))
                        .show_ui(ui, |ui| {
                            if ui.selectable_label(cur.is_none(), &default).clicked() {
                                set_meta(s, id, |m| m.effort = None);
                            }
                            for l in &levels {
                                if ui.selectable_label(cur.as_deref() == Some(l), level_name(entry.as_ref(), l)).clicked() {
                                    // The switch's on is kept as "on", so it shows as chosen.
                                    let e = if l == "on" { Some("on".into()) } else { effort_word(l) };
                                    set_meta(s, id, |m| m.effort = e);
                                }
                            }
                        })
                        .response
                        .on_hover_text(crate::shared::thinking_hint());
                }
                let choices = s.models(is_chat);
                let label = match &current {
                    Some(r) => {
                        format!("{} · {}", super::model_label(entry.as_ref().unwrap_or(&Value::Null), &r.model), s.host_name(&r.host))
                    }
                    None => "None".into(),
                };
                let shown = RichText::new(label).size(theme::META);
                // The picker gives way before the title does: the title keeps room for a word or two.
                // A select truncates to its ui's width (its own width is only a minimum).
                let room = (ui.available_width() - 140.0).clamp(160.0, 260.0 + PICKER_FRAME);
                let picked = ui
                    .allocate_ui_with_layout(vec2(room, theme::TAP.1), Layout::right_to_left(Align::Center), |ui| {
                        w::model_select(ui, ("model", id), shown, 120.0, &choices, current.as_ref(), "No model on a paired host.")
                    })
                    .inner;
                if let Some(p) = picked {
                    s.set_conversation(p.map(|i| (choices[i].r.clone(), choices[i].label.clone())));
                }
                // The title takes the room the controls leave, cut with an ellipsis.
                ui.with_layout(Layout::left_to_right(Align::Center), |ui| {
                    ui.add(egui::Label::new(RichText::new(&m.title).font(theme::semibold(theme::CHAT))).truncate()).on_hover_text(&m.title);
                });
            });
        });
        if !s.settings.open {
            s.retention_notice(ui, s.conversation().as_ref());
        }
    });
    ui.separator();

    let store = s.store.clone();
    let reading_at = s.reading.as_ref().filter(|r| r.chat == id && !r.task.is_finished()).map(|r| r.at);
    let read_off = s.read_aloud_problem();
    let v = s.chats.get_mut(id).expect("loaded above");
    let composer_h = v.composer_h.max(120.0);
    let mut open_image: Option<String> = None;
    let mut answer: Option<bool> = None;
    let mut act: Option<Act> = None;
    let busy = v.live.is_some();
    ScrollArea::vertical()
        .id_salt(("chat", id))
        .stick_to_bottom(true)
        .auto_shrink([false, false])
        .max_height(ui.available_height() - composer_h)
        .show(ui, |ui| {
            ui.add_space(16.0);
            let width = ui.available_width().min(760.0);
            let side = ((ui.available_width() - width) / 2.0).max(16.0);
            ui.horizontal(|ui| {
                ui.add_space(side);
                ui.vertical(|ui| {
                    ui.set_width(width - 32.0);
                    let n = v.records.len();
                    // Where the agent's turn being drawn began: its operator message and the top of its first answer.
                    let (mut user_at, mut turn_top) = (None::<usize>, ui.cursor().min.y);
                    let clip = ui.clip_rect();
                    let scale = ui.ctx().pixels_per_point();
                    // While a reply runs, its turn changes as results arrive: always drawn.
                    let settled = if busy { v.records.iter().rposition(|r| r.role() == "user").unwrap_or(0) } else { n };
                    v.heights.resize(n, None);
                    for (i, r) in v.records.iter().enumerate() {
                        let top = ui.cursor().min.y;
                        let known = v.heights[i].filter(|&(wd, sc, _)| wd == width && sc == scale).map(|(_, _, h)| h);
                        let editing = v.editing.as_ref().is_some_and(|(at, _)| *at == i);
                        if let Some(h) = known.filter(|h| i < settled && !editing && (top + h < clip.min.y || top > clip.max.y)) {
                            ui.add_space(h);
                            if r.role() == "user" {
                                user_at = Some(i);
                                turn_top = ui.cursor().min.y;
                            }
                            continue;
                        }
                        ui.push_id(i, |ui| {
                            match r.role() {
                                "user" => {
                                    if let Some((at, text)) = v.editing.as_mut().filter(|(at, _)| *at == i) {
                                        if let Some(a) = edit_box(ui, *at, text, !busy) {
                                            act = Some(a);
                                        }
                                    } else {
                                        let top = ui.cursor().min.y;
                                        user_block(ui, &store, r, &mut open_image);
                                        let hit = actions_row(ui, top, true, false, |ui| {
                                            // Right to left: Copy then Edit, as the web's row reads.
                                            let edit = w::quiet_icon(ui, "edit", crate::shared::message("edit"), !busy).clicked();
                                            w::copy_icon(ui, ("msg", i), r.text());
                                            edit.then_some(Act::Edit(i))
                                        });
                                        if hit.is_some() {
                                            act = hit;
                                        }
                                    }
                                    user_at = Some(i);
                                    turn_top = ui.cursor().min.y;
                                }
                                "assistant" => {
                                    if let Some(t) = &r.thinking {
                                        thinking(ui, t, i);
                                    }
                                    if !r.text().is_empty() {
                                        reply(ui, &store, r.text(), &mut open_image);
                                    }
                                    if r.stopped {
                                        ui.label(w::muted(ui, "Stopped"));
                                    }
                                    for (j, (call, result)) in tool_calls(&v.records, i).enumerate() {
                                        tool_line(ui, &store, (i, j), call, result, busy, &mut open_image);
                                    }
                                    ui.add_space(4.0);
                                }
                                _ => {}
                            }
                            // The agent's turn ends before the next operator message: its actions go under it.
                            let ends = r.role() != "user" && v.records.get(i + 1).is_none_or(|x| x.role() == "user");
                            if ends && !(busy && i + 1 == n) {
                                let from = user_at.map_or(0, |u| u + 1);
                                let text = v.records[from..=i]
                                    .iter()
                                    .filter(|x| x.role() == "assistant" && !x.text().is_empty())
                                    .map(|x| x.text())
                                    .collect::<Vec<_>>()
                                    .join("\n\n");
                                let reading = reading_at == Some(i);
                                let hit = actions_row(ui, turn_top, false, reading, |ui| {
                                    w::copy_icon(ui, ("msg", i), &text);
                                    if let Some(u) = user_at
                                        && w::quiet_icon(ui, "refresh", crate::shared::message("regenerate"), !busy).clicked()
                                    {
                                        return Some(Act::Regenerate(u));
                                    }
                                    // Read aloud only where the agent wrote words.
                                    if !text.trim().is_empty() {
                                        let (icon, tip) = if reading {
                                            ("stop", crate::shared::message("stopReading"))
                                        } else {
                                            ("speaker", read_off.unwrap_or(crate::shared::message("readAloud")))
                                        };
                                        if w::quiet_icon(ui, icon, tip, reading || read_off.is_none()).clicked() {
                                            return Some(Act::ReadAloud(i, text.clone()));
                                        }
                                    }
                                    None
                                });
                                if hit.is_some() {
                                    act = hit;
                                }
                            }
                        });
                        v.heights[i] = Some((width, scale, ui.cursor().min.y - top));
                    }
                    if let Some(l) = &mut v.live {
                        if !l.thinking.is_empty() {
                            thinking(ui, &l.thinking, v.records.len());
                        }
                        if !l.text.is_empty() {
                            reply(ui, &store, &l.text, &mut open_image);
                        }
                        if let Some(p) = l.progress {
                            ui.add(egui::ProgressBar::new(p as f32).desired_width(240.0).show_percentage());
                        }
                        if let Some((cmd, _)) = &l.ask {
                            w::card(ui, |ui| {
                                ui.horizontal(|ui| {
                                    crate::icons::icon(ui, "terminal", c.warn);
                                    ui.label(RichText::new("Run command").font(theme::semibold(theme::BODY)));
                                    ui.label(w::muted(ui, "No network · copy of the folder"));
                                });
                                egui::Frame::new().fill(c.tool).corner_radius(8).inner_margin(10).show(ui, |ui| {
                                    ui.set_width(ui.available_width());
                                    ui.add(egui::Label::new(w::mono(ui, cmd)).wrap().selectable(true));
                                });
                                ui.horizontal(|ui| {
                                    if w::primary(ui, "Allow", true).clicked() {
                                        answer = Some(true);
                                    }
                                    if w::secondary(ui, None, "Deny", false).clicked() {
                                        answer = Some(false);
                                    }
                                });
                            });
                        } else if let Some((text, tip)) = l.call.as_ref().and_then(call_line) {
                            ui.label(w::muted_facts(ui, &text, theme::META)).on_hover_text(tip);
                            if l.call.as_ref().is_some_and(|c| c.stats.output.is_none() && c.stats.read.is_none()) {
                                // The seconds tick while a server says nothing.
                                ui.ctx().request_repaint_after(std::time::Duration::from_secs(1));
                            }
                        } else if l.text.is_empty() && l.thinking.is_empty() {
                            ui.spinner();
                        }
                    }
                    for (k, q) in v.queued.iter().enumerate() {
                        if queued_row(ui, &store, q, &mut open_image) {
                            act = Some(Act::Unqueue(k));
                        }
                    }
                    if let Some(e) = &v.error {
                        w::error(ui, e);
                    }
                    if v.records.is_empty() && v.live.is_none() {
                        ui.add_space(80.0);
                        ui.vertical_centered(|ui| ui.label(w::muted(ui, "No messages yet.")));
                    }
                });
            });
            ui.add_space(16.0);
        });
    if let (Some(a), Some(l)) = (answer, v.live.as_mut())
        && let Some((_, tx)) = l.ask.take()
    {
        let _ = tx.send(a);
    }
    match act {
        Some(Act::Edit(i)) => v.editing = v.records.get(i).map(|r| (i, r.text().to_string())),
        Some(Act::CancelEdit) => v.editing = None,
        Some(Act::Unqueue(k)) => {
            v.queued.remove(k);
        }
        Some(Act::Resend(i, text)) => {
            v.editing = None;
            resend(s, rt, waker, id, i, text);
        }
        Some(Act::Regenerate(u)) => regenerate(s, rt, waker, id, u),
        Some(Act::ReadAloud(at, text)) => read_aloud(s, rt, waker, id, at, text),
        None => {}
    }
    if let Some(p) = open_image {
        super::viewer::open(s, &p);
        return;
    }
    let top = ui.cursor().top();
    composer(s, rt, waker, ui, id);
    let h = ui.cursor().top() - top;
    if let Some(v) = s.chats.get_mut(id)
        && (v.composer_h - h).abs() > 0.5
    {
        v.composer_h = h;
        ui.ctx().request_repaint();
    }
}

/// What a message's actions asked for.
enum Act {
    Regenerate(usize),
    /// Read aloud the turn that ends at this record, or stop it.
    ReadAloud(usize, String),
    Edit(usize),
    Resend(usize, String),
    CancelEdit,
    Unqueue(usize),
}

/// A message's actions (the web's `.msg-actions`): quiet icon buttons under
/// it, shown on hover or when a button has keyboard focus. `top` is
/// where the message began; `right` puts the row at the right, under the
/// operator's block.
fn actions_row(ui: &mut Ui, top: f32, right: bool, keep: bool, add: impl FnOnce(&mut Ui) -> Option<Act>) -> Option<Act> {
    let width = ui.available_width();
    let (row, _) = ui.allocate_exact_size(vec2(width, 30.0), egui::Sense::hover());
    let over = egui::Rect::from_min_max(egui::pos2(row.left(), top), row.max);
    let focus = ui.memory(|m| m.focused());
    let focused = focus.is_some_and(|f| ui.ctx().read_response(f).is_some_and(|r| row.contains_rect(r.rect)));
    // Keep the controls in tab order when the pointer leaves the message.
    // `keep`: a row with a control at work (Stop reading) stays in sight.
    let visible = keep || ui.rect_contains_pointer(over) || focused;
    let layout = if right { Layout::right_to_left(Align::Center) } else { Layout::left_to_right(Align::Center) };
    ui.scope_builder(egui::UiBuilder::new().max_rect(row).layout(layout), |ui| {
        if !visible {
            ui.set_opacity(0.0);
        }
        ui.spacing_mut().item_spacing.x = 2.0;
        let result = add(ui);
        // Tab can enter the row while its buttons are being laid out.
        if !visible && ui.memory(|m| m.focused()) != focus {
            ui.ctx().request_discard("Show the newly focused message actions");
        }
        result
    })
    .inner
}

/// Enter sends as the text stands; Shift+Enter breaks the line at the cursor.
const NEW_LINE: egui::KeyboardShortcut = egui::KeyboardShortcut::new(egui::Modifiers::SHIFT, egui::Key::Enter);

/// The operator's message being edited (the web's `EditBox`): Cancel, and
/// Send, which answers it again from there; off (`idle` false) while a
/// reply runs, as the pencil is.
fn edit_box(ui: &mut Ui, at: usize, text: &mut String, idle: bool) -> Option<Act> {
    let c = w::p(ui);
    let mut out = None;
    ui.with_layout(Layout::top_down(Align::Max), |ui| {
        egui::Frame::new().fill(c.user_block).corner_radius(12).inner_margin(egui::Margin::symmetric(14, 10)).show(ui, |ui| {
            ui.set_width(560.0_f32.min(ui.available_width()));
            let r = ui.add(
                egui::TextEdit::multiline(text)
                    .return_key(NEW_LINE)
                    .frame(egui::Frame::NONE)
                    .desired_rows(2)
                    .desired_width(f32::INFINITY)
                    .font(egui::FontId::proportional(theme::CHAT)),
            );
            w::autofocus(ui, &r);
            let enter = r.has_focus() && ui.input(|i| i.key_pressed(egui::Key::Enter) && !i.modifiers.shift);
            ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                let ready = idle && !text.trim().is_empty();
                if (w::primary(ui, "Send", ready).clicked() || enter) && ready {
                    out = Some(Act::Resend(at, text.trim().to_string()));
                }
                if w::cancel(ui) {
                    out = Some(Act::CancelEdit);
                }
            });
        });
    });
    ui.add_space(8.0);
    out
}

/// A follow-up waiting behind the reply, faded (the web's queued row),
/// with the pictures it will send under its text; true when Delete was
/// pressed.
fn queued_row(ui: &mut Ui, store: &Arc<Store>, (text, images): &(String, Vec<String>), open: &mut Option<String>) -> bool {
    let c = w::p(ui);
    let mut gone = false;
    ui.with_layout(Layout::top_down(Align::Max), |ui| {
        ui.horizontal(|ui| {
            ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                if w::link(ui, "Delete").on_hover_text(crate::shared::message("deleteQueued")).clicked() {
                    gone = true;
                }
                ui.label(w::muted(ui, format!("You · {}", crate::shared::message("waiting"))));
            });
        });
        egui::Frame::new().fill(c.user_block).corner_radius(12).inner_margin(egui::Margin::symmetric(14, 10)).show(ui, |ui| {
            ui.set_max_width(560.0);
            ui.add(egui::Label::new(RichText::new(text).size(theme::CHAT).color(c.muted)).wrap());
        });
        if !images.is_empty() {
            ui.add_space(6.0);
            pictures(ui, store, images, egui::Color32::from_white_alpha(140), open);
        }
    });
    ui.add_space(8.0);
    gone
}

/// Tokens as the web's chat says them: whole below 10,000, then thousands
/// ("48.2k"), whole from 100k (web/src/CallStats.tsx `tokens`).
fn tokens(n: u64) -> String {
    if n < 10_000 {
        let s = n.to_string();
        let mut out = String::new();
        for (k, ch) in s.chars().enumerate() {
            if k > 0 && (s.len() - k).is_multiple_of(3) {
                out.push(',');
            }
            out.push(ch);
        }
        out
    } else if n < 100_000 {
        format!("{:.1}k", n as f64 / 1000.0)
    } else {
        format!("{:.0}k", n as f64 / 1000.0)
    }
}

fn per_second(r: f64) -> String {
    if r < 100.0 {
        let s = format!("{r:.1}");
        format!("{} tok/s", s.strip_suffix(".0").unwrap_or(&s))
    } else {
        format!("{} tok/s", tokens(r.round() as u64))
    }
}

/// The live call's line and its tooltip, as web/src/CallStats.tsx `callLine`
/// says them; none while nothing is known (the spinner stays).
fn call_line(c: &Call) -> Option<(String, String)> {
    let s = &c.stats;
    // While the reply's words stream they show themselves.
    if c.writing.is_none() && s.output.is_some() {
        return None;
    }
    let cached = s.cached.unwrap_or(0);
    let mut parts: Vec<String> = Vec::new();
    if let Some(p) = s.prompt {
        parts.push(if cached > 0 {
            format!("{} prompt tokens, {} from cache", tokens(p), tokens(cached))
        } else {
            format!("{} prompt tokens", tokens(p))
        });
    }
    if let Some(r) = s.read_rate {
        parts.push(format!("read at {}", per_second(r)));
    }
    if let Some(out) = s.output {
        let word = match c.writing {
            Some("tool") => "Writing a tool call",
            Some("thinking") => "Thinking",
            _ => "Writing",
        };
        let approx = if c.exact { "" } else { "≈" };
        let rate = s.output_rate.map(|r| format!(" · {}", per_second(r))).unwrap_or_default();
        if !c.exact {
            parts.push("output counted from the text: the server reports no count while writing".into());
        }
        return Some((format!("{word} · {approx}{} tokens{rate}", tokens(out)), parts.join(" · ")));
    }
    if let (Some(p), Some(read)) = (s.prompt, s.read) {
        let fresh = read.max(p.saturating_sub(cached));
        let rate = s.read_rate.map(|r| format!(" · {}", per_second(r))).unwrap_or_default();
        return Some((format!("Reading {} of {} new{rate}", tokens(read), tokens(fresh)), parts.join(" · ")));
    }
    if let Some(p) = s.prompt {
        parts.push("the server reports no reading progress".into());
        return Some((format!("Prompt {} · {} s", tokens(p), c.since.elapsed().as_secs()), parts.join(" · ")));
    }
    None
}

/// An agent reply as Markdown; a link to a store file opens it, and a store
/// picture shows inline.
/// Starts reading a turn aloud, or stops it if that turn is being read; one reading at a time.
fn read_aloud(s: &mut Session, rt: &tokio::runtime::Runtime, waker: &Waker, id: &str, at: usize, text: String) {
    let same = s.reading.as_ref().is_some_and(|r| r.chat == id && r.at == at && !r.task.is_finished());
    if let Some(r) = s.reading.take() {
        r.task.abort();
    }
    if same {
        return;
    }
    let Some(voice) = s.voice() else { return };
    let (waker, chat) = (waker.clone(), id.to_string());
    let task = rt.spawn(async move {
        let r = crate::speak::read_aloud(voice, text).await.map_err(|e| e.to_string());
        waker.send(super::Msg::ReadAloud(chat, r));
    });
    s.reading = Some(super::Reading { chat: id.to_string(), at, task });
}

/// A reading ended: its error goes on the chat's error line.
pub fn read_out(s: &mut Session, chat: &str, r: Result<(), String>) {
    if let (Err(e), Some(v)) = (r, s.chats.get_mut(chat)) {
        v.error = Some(e);
    }
}

/// The chat's own LoRA strengths to send: only for the model they were set
/// on, and only adapters it still loads.
fn chat_loras(m: &ChatMeta, model: &crate::state::ModelRef, entry: &Value) -> Option<Vec<crate::state::LoraStrength>> {
    let loaded = super::settings::loaded_loras(entry);
    let list: Vec<_> =
        m.loras.as_ref().filter(|l| &l.model == model)?.list.iter().filter(|x| loaded.iter().any(|(f, _)| *f == x.file)).cloned().collect();
    (!list.is_empty()).then_some(list)
}

fn reply(ui: &mut Ui, store: &Arc<Store>, text: &str, open: &mut Option<String>) {
    let c = w::p(ui);
    if let Some(p) = super::markdown::show(ui, &c, text, theme::CHAT, Some((store, ""))).and_then(|h| super::html::resolve("", &h))
        && store.state().files.contains_key(&p)
    {
        *open = Some(p);
    }
}

fn user_block(ui: &mut Ui, store: &Arc<Store>, r: &Record, open: &mut Option<String>) {
    let c = w::p(ui);
    ui.with_layout(Layout::top_down(Align::Max), |ui| {
        egui::Frame::new().fill(c.user_block).corner_radius(12).inner_margin(egui::Margin::symmetric(14, 10)).show(ui, |ui| {
            ui.set_max_width(560.0);
            ui.add(egui::Label::new(RichText::new(r.text()).size(theme::CHAT)).wrap().selectable(true));
            pictures(ui, store, &r.images, egui::Color32::WHITE, open);
        });
    });
}

/// Reasoning, folded under the web marker's words (Show reasoning, Hide reasoning).
fn thinking(ui: &mut Ui, t: &str, salt: usize) {
    let id = ui.make_persistent_id(("thinking", salt));
    let open = egui::collapsing_header::CollapsingState::load(ui.ctx(), id).is_some_and(|s| s.is_open());
    egui::CollapsingHeader::new(w::muted(ui, shared::reasoning(open)))
        .id_salt(("thinking", salt))
        .default_open(false)
        .icon(w::chevron)
        .show(ui, |ui| {
            ui.add(egui::Label::new(w::muted(ui, t)).wrap());
        });
}

/// The agent saves results in call order immediately after this answer.
/// Hosts can reuse a call ID in another answer, including the fallback call_0.
fn tool_calls(records: &[Record], at: usize) -> impl Iterator<Item = (&Value, Option<&Record>)> {
    let mut results = records[at + 1..].iter().take_while(|r| r.role() == "tool");
    records[at].msg["tool_calls"].as_array().into_iter().flatten().map(move |call| {
        let result = results.next().filter(|r| r.msg["tool_call_id"] == call["id"]);
        (call, result)
    })
}

/// One tool call, folded to the web marker's line: its name, its main
/// argument in mono, then running, done or failed.
fn tool_line(
    ui: &mut Ui,
    store: &Arc<Store>,
    position: (usize, usize),
    call: &Value,
    result: Option<&Record>,
    live: bool,
    open: &mut Option<String>,
) {
    let c = w::p(ui);
    let name = call["function"]["name"].as_str().unwrap_or("tool");
    let args: Value = serde_json::from_str(call["function"]["arguments"].as_str().unwrap_or("{}")).unwrap_or(Value::Null);
    let main = ["path", "image", "command", "pattern", "prompt"].iter().find_map(|k| args[*k].as_str()).unwrap_or("").to_string();
    let main: String = main.lines().next().unwrap_or("").chars().take(80).collect();
    let state = match result {
        Some(r) if r.text().starts_with("Error:") => Some("failed"),
        Some(_) => Some("done"),
        None if live => Some("running"),
        None => None,
    };
    let mut head = egui::text::LayoutJob::default();
    let mono = egui::FontId::monospace(theme::CAPTION);
    head.append(
        name,
        0.0,
        egui::TextFormat::simple(egui::FontId::new(theme::CAPTION, egui::FontFamily::Name("semibold".into())), c.accent),
    );
    if !main.is_empty() {
        head.append(&main, 6.0, egui::TextFormat::simple(mono, c.fg));
    }
    if let Some(st) = state {
        let color = if st == "failed" { c.danger } else { c.muted };
        head.append(st, 6.0, egui::TextFormat::simple(egui::FontId::proportional(theme::META), color));
    }
    egui::Frame::new().fill(c.tool).corner_radius(8).inner_margin(egui::Margin::symmetric(8, 2)).show(ui, |ui| {
        ui.set_width(ui.available_width());
        egui::CollapsingHeader::new(head).id_salt(("tool", position, &call["id"])).default_open(false).icon(w::chevron).show(ui, |ui| {
            if let Some(p) = args["content"].as_str().or(args["new"].as_str()) {
                ui.add(egui::Label::new(w::mono(ui, p.chars().take(4000).collect::<String>())).wrap());
                ui.separator();
            }
            if let Some(r) = result {
                ui.add(egui::Label::new(w::mono(ui, r.text().chars().take(8000).collect::<String>())).wrap().selectable(true));
            }
        });
        if let Some(r) = result {
            pictures(ui, store, &r.images, egui::Color32::WHITE, open);
        }
    });
    ui.add_space(4.0);
}

/// Pictures from the store, at their own size up to 320 by 200 px (a
/// waiting follow-up's faded by `tint`, as its text is); a click opens the
/// viewer. They run left to right in the order given, in a block as wide as
/// its widest row, so the operator's stay in order against the right edge.
/// Rows align at the top: centred, a small picture that wraps takes the
/// height of the row before it.
fn pictures(ui: &mut Ui, store: &Arc<Store>, paths: &[String], tint: egui::Color32, open: &mut Option<String>) {
    if paths.is_empty() {
        return;
    }
    let style = |i: egui::Image<'static>| i.fit_to_original_size(1.0).max_size(vec2(320.0, 200.0)).corner_radius(8).tint(tint);
    let missing = |ui: &Ui, p: &str| w::muted(ui, format!("{p} (missing)"));
    let room = ui.available_width();
    let widths = paths.iter().map(|p| match super::viewer::inline_size(ui, store, p, vec2(room, f32::INFINITY), style) {
        Some(size) => size.x,
        None => {
            let text = egui::WidgetText::from(missing(ui, p));
            text.into_galley(ui, Some(egui::TextWrapMode::Extend), f32::INFINITY, egui::TextStyle::Body).size().x
        }
    });
    let width = widest_row(widths, ui.spacing().item_spacing.x, room);
    ui.allocate_ui_with_layout(vec2(width, 0.0), Layout::left_to_right(Align::TOP).with_main_wrap(true), |ui| {
        for p in paths {
            if let Some(r) = super::viewer::inline(ui, store, p, style) {
                if r.on_hover_text(p).clicked() {
                    *open = Some(p.clone());
                }
            } else {
                ui.label(missing(ui, p));
            }
        }
    });
}

/// The width of the widest row when items `gap` apart wrap in `room`.
fn widest_row(widths: impl Iterator<Item = f32>, gap: f32, room: f32) -> f32 {
    let (mut row, mut widest) = (0.0_f32, 0.0_f32);
    for width in widths {
        // Whole points, so rounding never wraps a row early.
        let width = width.ceil();
        row = if row > 0.0 && row + gap + width <= room { row + gap + width } else { width };
        widest = widest.max(row);
    }
    widest.min(room)
}

/// Warn from 80 %, danger from 95 % (web/src/ContextMeter.tsx `contextLevel`).
fn context_color(c: &theme::Palette, percent: u64) -> egui::Color32 {
    if percent >= 95 {
        c.danger
    } else if percent >= 80 {
        c.warn
    } else {
        c.muted
    }
}

/// A drop on a chat, sealed: pictures are attached, other files named in
/// the message for the agent to read.
pub fn dropped(s: &mut Session, id: &str, r: Result<Vec<String>, String>) {
    let Some(v) = s.chats.get_mut(id) else { return };
    match r {
        Ok(paths) => {
            for p in paths {
                if crate::tools::mime(&p).starts_with("image/") {
                    v.attach.push(p);
                } else {
                    if !v.input.is_empty() && !v.input.ends_with(char::is_whitespace) {
                        v.input.push(' ');
                    }
                    v.input.push_str(&p);
                }
            }
        }
        Err(e) => v.error = Some(e),
    }
}

fn composer(s: &mut Session, rt: &tokio::runtime::Runtime, waker: &Waker, ui: &mut Ui, id: &str) {
    let c = w::p(ui);
    let store = s.store.clone();
    let window = window(s, id);
    // Files dropped on the chat go into the store: pictures are attached,
    // other files named in the message for the agent to read.
    if let Some(drop) = super::dropped_here(ui) {
        let (n, at) = (drop.len(), id.to_string());
        s.in_background(
            "Importing",
            n,
            move |store, folder| super::files::import_dropped(store, folder, &drop, "uploads").map_err(|e| e.to_string()),
            move |r| super::Msg::Dropped(super::Dropped::Chat(at), r),
        );
    }
    super::drop_hint(ui, "Drop to attach", "will be sealed into the store under uploads");
    let mut go = false;
    let mut halt = false;
    let width = ui.available_width().min(760.0);
    ui.horizontal(|ui| {
        ui.add_space(((ui.available_width() - width) / 2.0).max(16.0));
        let v = s.chats.get_mut(id).expect("loaded");
        let busy = v.live.is_some();
        egui::Frame::new().fill(c.panel).stroke(egui::Stroke::new(1.0, c.edge)).corner_radius(theme::RADIUS.1 as u8).inner_margin(10).show(
            ui,
            |ui| {
                ui.set_width(width - 52.0);
                ui.vertical(|ui| {
                    if !v.attach.is_empty() {
                        ui.horizontal_wrapped(|ui| {
                            let mut drop = None;
                            for (i, a) in v.attach.iter().enumerate() {
                                ui.label(w::mono(ui, a));
                                if w::icon_button_sm(ui, "close", "Remove").clicked() {
                                    drop = Some(i);
                                }
                            }
                            if let Some(i) = drop {
                                v.attach.remove(i);
                            }
                        });
                    }
                    let r = ui.add(
                        egui::TextEdit::multiline(&mut v.input)
                            .return_key(NEW_LINE)
                            .hint_text(if busy { crate::shared::message("followUp") } else { "Message" })
                            .frame(egui::Frame::NONE)
                            .desired_rows(2)
                            .desired_width(f32::INFINITY)
                            .font(egui::FontId::proportional(theme::CHAT)),
                    );
                    if r.has_focus() && ui.input(|i| i.key_pressed(egui::Key::Enter) && !i.modifiers.shift) {
                        go = true;
                    }
                    ui.horizontal(|ui| {
                        let attach = w::icon_button_sm(ui, "plus", "Attach an image from the store");
                        if let Some(p) = super::files::pick_picture(&attach, &store)
                            && !v.attach.contains(&p)
                        {
                            v.attach.push(p);
                        }
                        if let (Some(used), Some(win)) = (v.fill(), window) {
                            let pct = used * 100 / win;
                            let mut job = egui::text::LayoutJob::default();
                            job.append(
                                &format!("{} ", crate::shared::context()),
                                0.0,
                                egui::TextFormat::simple(egui::FontId::proportional(theme::CAPTION), c.muted),
                            );
                            job.append(
                                &format!("{pct}%"),
                                0.0,
                                egui::TextFormat::simple(egui::FontId::monospace(theme::CAPTION), context_color(&c, pct)),
                            );
                            ui.label(job).on_hover_text(format!("{} of {} tokens", tokens(used), tokens(win)));
                        }
                        ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                            if busy {
                                // Stop in Send's place and shape, as the web has it.
                                let b = egui::Button::new("")
                                    .stroke(egui::Stroke::NONE)
                                    .fill(c.accent)
                                    .corner_radius(16)
                                    .min_size(vec2(32.0, 32.0));
                                let r = ui.add(b).on_hover_text("Stop");
                                crate::icons::paint(
                                    ui,
                                    egui::Rect::from_center_size(r.rect.center(), vec2(16.0, 16.0)),
                                    "stop",
                                    c.accent_fg,
                                );
                                if r.clicked() {
                                    halt = true;
                                }
                            } else {
                                let ready = !v.input.trim().is_empty();
                                let b = egui::Button::new("")
                                    .stroke(egui::Stroke::NONE)
                                    .fill(if ready { c.accent } else { c.hover })
                                    .corner_radius(16)
                                    .min_size(vec2(32.0, 32.0));
                                let r = ui.add_enabled(ready, b).on_hover_text("Send");
                                crate::icons::paint(
                                    ui,
                                    egui::Rect::from_center_size(r.rect.center(), vec2(16.0, 16.0)),
                                    "up",
                                    if ready { c.accent_fg } else { c.muted },
                                );
                                if r.clicked() {
                                    go = true;
                                }
                            }
                        });
                    });
                });
            },
        );
    });
    ui.add_space(12.0);
    if halt {
        stop(s, id);
        return;
    }
    let Some(v) = s.chats.get_mut(id).filter(|_| go) else { return };
    let text = v.input.trim().to_string();
    if text.is_empty() {
        return;
    }
    if v.live.is_some() {
        // A follow-up waits behind the reply, as the web's does.
        let images = std::mem::take(&mut v.attach);
        v.queued.push((text, images));
        v.input.clear();
        return;
    }
    // A chat near its model's context would be refused: say so before sending.
    if context_full(s, id) {
        if let Some(v) = s.chats.get_mut(id) {
            v.error = Some(agent::CONTEXT_FULL.into());
        }
        return;
    }
    let Some(v) = s.chats.get_mut(id) else { return };
    v.input.clear();
    let images = std::mem::take(&mut v.attach);
    send(s, rt, waker, id, text, images);
}

#[cfg(test)]
mod tests {
    use super::{Record, actions_row, theme, tool_calls, w};
    use egui::{Context, Event, Key, Modifiers, RawInput};

    /// Enter sends an edited message as it stands, wherever the cursor is.
    #[test]
    fn enter_in_the_edit_box_leaves_the_text_alone() {
        let ctx = Context::default();
        theme::install(&ctx);
        let mut text = "hello world".to_string();
        let mut sent = None;
        for (key, modifiers) in [
            (None, Modifiers::NONE),
            (Some(Key::ArrowLeft), Modifiers::NONE),
            (Some(Key::Enter), Modifiers::SHIFT),
            (Some(Key::Enter), Modifiers::NONE),
        ] {
            let events = key.map(|key| Event::Key { key, physical_key: None, pressed: true, repeat: false, modifiers });
            let input = RawInput { events: [Event::ModifiersChanged(modifiers)].into_iter().chain(events).collect(), ..Default::default() };
            let mut frame = ctx.run_ui(input, |ui| {
                if let Some(super::Act::Resend(_, t)) = super::edit_box(ui, 0, &mut text, true) {
                    sent = Some(t);
                }
            });
            frame.textures_delta.clear();
        }
        assert_eq!(sent.as_deref(), Some("hello worl\nd"));
    }

    /// A follow-up goes when the reply it waits behind ends, whatever is on
    /// screen, and an edit can't start a second reply beside the first.
    #[test]
    fn one_reply_runs_at_a_time_and_a_follow_up_goes_when_it_ends() {
        use crate::state::ModelRef;
        use crate::ui::{HostView, View, tests::session};
        let rt = tokio::runtime::Runtime::new().unwrap();
        let (_dir, mut s, waker, _rx) = session(&rt);
        let View::Chat(id) = s.view.clone() else { panic!("a chat") };
        let pin = crate::host::Pin { name: "Studio".into(), fingerprint: "fp".into(), addresses: vec!["127.0.0.1:1".into()] };
        let host = crate::host::Host::new(&s.id, pin).unwrap();
        let models = vec![serde_json::json!({ "id": "m", "kind": "chat", "capabilities": {} })];
        s.hosts.insert("fp".into(), HostView { host, status: None, models, recipes: vec![] });
        super::set_meta(&s, &id, |m| m.model = Some(ModelRef { host: "fp".into(), model: "m".into() }));
        s.chats.entry(id.clone()).or_default().loaded = true;
        super::send(&mut s, &rt, &waker, &id, "first".into(), vec![]);
        super::resend(&mut s, &rt, &waker, &id, 0, "edited".into());
        let texts = |s: &super::Session| s.chats[&id].records.iter().map(|r| r.text().to_string()).collect::<Vec<_>>();
        assert_eq!(texts(&s), ["first"], "refused while the reply runs");
        s.chats.get_mut(&id).unwrap().queued.push(("second".into(), vec![]));
        s.view = View::Files;
        super::event(&mut s, &rt, &waker, &id, super::Event::Done);
        assert_eq!(texts(&s), ["first", "second"]);
        // A reply that fails gives the next one back to the box.
        s.chats.get_mut(&id).unwrap().queued.push(("third".into(), vec!["a.png".into()]));
        super::event(&mut s, &rt, &waker, &id, super::Event::Error("The host can't be reached.".into()));
        super::event(&mut s, &rt, &waker, &id, super::Event::Done);
        let v = &s.chats[&id];
        assert_eq!((v.input.as_str(), v.attach.as_slice(), v.records.len()), ("third", &["a.png".to_string()][..], 2));
    }

    /// A long tool result fills the context before the host has counted it.
    #[test]
    fn what_a_tool_added_counts_towards_a_full_context() {
        use crate::ui::{HostView, View, tests::session};
        let rt = tokio::runtime::Runtime::new().unwrap();
        let (_dir, mut s, waker, _rx) = session(&rt);
        let View::Chat(id) = s.view.clone() else { panic!("a chat") };
        let pin = crate::host::Pin { name: "Studio".into(), fingerprint: "fp".into(), addresses: vec!["127.0.0.1:1".into()] };
        let host = crate::host::Host::new(&s.id, pin).unwrap();
        let models = vec![serde_json::json!({ "id": "m", "kind": "chat", "contextLength": 8192, "capabilities": {} })];
        s.hosts.insert("fp".into(), HostView { host, status: None, models, recipes: vec![] });
        super::set_meta(&s, &id, |m| m.model = Some(crate::state::ModelRef { host: "fp".into(), model: "m".into() }));
        s.chats.entry(id.clone()).or_default().loaded = true;
        super::event(&mut s, &rt, &waker, &id, super::Event::Usage { prompt: 6000, completion: 100 });
        assert!(!super::context_full(&s, &id));
        let msg = serde_json::json!({ "role": "tool", "tool_call_id": "c", "content": "x".repeat(8192) });
        super::event(&mut s, &rt, &waker, &id, super::Event::Saved(Record { msg, images: vec![], thinking: None, stopped: false }));
        assert!(super::context_full(&s, &id));
    }

    #[test]
    fn a_chats_lora_strengths_go_only_to_the_model_they_were_set_on() {
        use crate::state::{ChatLoras, ChatMeta, LoraStrength, ModelRef};
        use serde_json::json;

        let model = ModelRef { host: "h".into(), model: "qwen.gguf".into() };
        let other = ModelRef { host: "h".into(), model: "other.gguf".into() };
        let strength = |file: &str, strength| LoraStrength { file: file.into(), strength };
        let meta = ChatMeta {
            id: "c".into(),
            title: String::new(),
            model: Some(model.clone()),
            system: String::new(),
            effort: None,
            ablate: None,
            loras: Some(ChatLoras { model: model.clone(), list: vec![strength("a.gguf", 0.5), strength("gone.gguf", 1.0)] }),
            updated: 0,
        };
        let entry = json!({ "loras": [{ "file": "a.gguf", "strength": 1.0 }, { "file": "b.gguf", "strength": 0.8 }] });
        assert_eq!(
            super::chat_loras(&meta, &model, &entry),
            Some(vec![strength("a.gguf", 0.5)]),
            "an adapter the model dropped is left out"
        );
        assert_eq!(super::chat_loras(&meta, &other, &entry), None, "another model keeps its own");
    }

    #[test]
    fn tool_ids_can_repeat_between_answers() {
        use serde_json::json;

        let record = |msg| Record { msg, images: vec![], thinking: None, stopped: false };
        let answer = record(json!({"role": "assistant", "tool_calls": [{"id": "call_0"}]}));
        let result = |text: &str| record(json!({"role": "tool", "tool_call_id": "call_0", "content": text}));
        let records = [answer.clone(), result("first"), answer.clone(), result("second"), answer];
        let shown = |at| tool_calls(&records, at).next().unwrap().1.map(Record::text);
        assert_eq!(shown(0), Some("first"));
        assert_eq!(shown(2), Some("second"));
        assert_eq!(shown(4), None);
    }

    #[test]
    fn tab_reveals_message_actions_without_a_pointer() {
        let ctx = Context::default();
        theme::install(&ctx);
        let mut visited = Vec::new();
        for step in 0..6 {
            let mut input = RawInput::default();
            if step > 0 {
                input.events.push(Event::Key {
                    key: Key::Tab,
                    physical_key: None,
                    pressed: true,
                    repeat: false,
                    modifiers: Modifiers::NONE,
                });
            }
            let mut focused = None;
            let mut frame = ctx.run_ui(input, |ui| {
                egui::CentralPanel::default().show(ui, |ui| {
                    if ui.button("Before").has_focus() {
                        focused = Some("before");
                    }
                    let top = ui.cursor().top();
                    ui.label("An example message");
                    actions_row(ui, top, false, false, |ui| {
                        if w::quiet_icon(ui, "edit", "Edit", true).has_focus() && ui.opacity() > 0.0 {
                            focused = Some("edit");
                        }
                        None
                    });
                    if ui.button("After").has_focus() {
                        focused = Some("after");
                    }
                });
            });
            frame.textures_delta.clear();
            visited.extend(focused);
        }
        assert!(visited.windows(3).any(|w| w == ["before", "edit", "after"]), "{visited:?}");
    }

    /// A chosen name stays when the first message is sent or edited, a name
    /// made from that message follows it, and going back to an earlier message
    /// ends what belonged to the later ones: an open edit box, a reading.
    #[test]
    fn going_back_in_a_chat_keeps_its_name_and_drops_what_came_after() {
        use crate::ui::{Reading, View, tests::session};
        let rt = tokio::runtime::Runtime::new().unwrap();
        let (_dir, mut s, waker, _rx) = session(&rt);
        let View::Chat(id) = s.view.clone() else { panic!("a chat") };
        s.chats.entry(id.clone()).or_default().loaded = true;
        let title = |s: &super::Session| s.store.state().chats.iter().find(|m| m.id == id).unwrap().title.clone();
        let idle = |s: &mut super::Session| s.chats.get_mut(&id).unwrap().live = None;
        super::send(&mut s, &rt, &waker, &id, "first question".into(), vec![]);
        assert_eq!(title(&s), "first question");
        idle(&mut s);
        super::resend(&mut s, &rt, &waker, &id, 0, "better question".into());
        assert_eq!(title(&s), "better question");
        idle(&mut s);
        super::set_meta(&s, &id, |m| m.title = "Tax 2026".into());
        super::resend(&mut s, &rt, &waker, &id, 0, "third question".into());
        assert_eq!(title(&s), "Tax 2026");
        idle(&mut s);

        super::send(&mut s, &rt, &waker, &id, "later".into(), vec![]);
        idle(&mut s);
        s.chats.get_mut(&id).unwrap().editing = Some((1, "later, being edited".into()));
        let task = rt.spawn(std::future::pending());
        s.reading = Some(Reading { chat: id.clone(), at: 1, task });
        assert!(super::truncate(&mut s, &id, 1));
        assert!(s.chats[&id].editing.is_none() && s.reading.is_none());
    }
}
