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
pub mod sidebar;
pub mod translate;
pub mod viewer;
pub mod widgets;

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::mpsc::{Receiver, Sender, channel};
use std::time::{Duration, Instant};

use egui::{RichText, Ui, vec2};
use serde_json::Value;

use crate::agent;
use crate::host::{Host, Pin};
use crate::state::{ModelRef, Store};
use crate::store::Vault;
use crate::theme;
use crate::tls::Identity;
use widgets as w;

/// How long Lock and Quit wait for the work to stop, and then for the hosts to forget, all of them together.
const FORGET_FOR: Duration = Duration::from_secs(3);

/// Stops `tasks` and waits, up to `deadline` in all, until each has let go
/// of its connection and the store; then runs `forgets` side by side, up
/// to `deadline` again (about twice it at worst). `replies` were told to
/// stop: they save what they wrote first, and are cut off at the deadline.
async fn teardown<F>(
    replies: Vec<tokio::task::JoinHandle<()>>,
    mut tasks: Vec<tokio::task::JoinHandle<()>>,
    forgets: impl IntoIterator<Item = F>,
    deadline: Duration,
) where
    F: std::future::Future<Output = anyhow::Result<()>>,
{
    let stop = Instant::now();
    for t in &tasks {
        t.abort();
    }
    for mut t in replies {
        if tokio::time::timeout(deadline.saturating_sub(stop.elapsed()), &mut t).await.is_err() {
            t.abort();
            tasks.push(t);
        }
    }
    for t in tasks {
        let _ = tokio::time::timeout(deadline.saturating_sub(stop.elapsed()), t).await;
    }
    let _ = tokio::time::timeout(deadline, futures::future::join_all(forgets)).await;
}

/// The engine's name when it keeps a chat's text after Delete (host/API.md,
/// "Forget"): Maya and Strata have no way to erase their cache, and vLLM only on a
/// host that says it `forgets`.
fn keeps_text(m: &Value) -> Option<&'static str> {
    if m["engine"] == "maya" {
        Some("Maya")
    } else if m["engine"] == "strata" {
        Some("Strata")
    } else if m["server"] == "vllm" && m["forgets"] != true {
        Some("vLLM")
    } else {
        None
    }
}

fn retention(engine: &str) -> String {
    format!("After you delete a chat, {engine} keeps its text in memory until the model unloads.")
}

/// Work that finished off the window's thread.
pub enum Msg {
    Opened(Result<Vault, String>),
    Status(String, Result<Value, String>),
    Models(String, Result<Vec<Value>, String>),
    Recipes(String, Result<Vec<Value>, String>),
    /// From the pairing of this number.
    Paired(u64, Result<Pin, String>),
    Chat(String, agent::Event),
    Images(images::Msg),
    /// From the Translate job of this number.
    Translate(u64, translate::Msg),
    PassChanged(Result<(), String>),
    /// The name of a host unpaired here that couldn't be told.
    StillPaired(String),
    /// Messages found for a sidebar search: the query and its hits.
    Search(String, Vec<sidebar::Hit>),
    /// A reading aloud ended, in this chat.
    ReadAloud(String, Result<(), String>),
    /// A drop sealed into the store off the window's thread: where it
    /// landed and the paths it took.
    Dropped(Dropped, Result<Vec<String>, String>),
    /// Plain copies written out (their names), or files imported (a count).
    Exported(Result<Vec<String>, String>),
    Imported(Result<usize, String>),
    /// A background job's answer and the unlock it belongs to.
    Job(u64, Box<Msg>),
}

/// The view a drop landed on, which takes what it sealed.
pub enum Dropped {
    Files,
    Chat(String),
    Images,
    Translate,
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
    pub sidebar: sidebar::Sidebar,
    pub files: files::FilesView,
    pub viewer: Option<viewer::Viewer>,
    pub images: images::ImagesView,
    pub translate: translate::TranslateView,
    pub commands: crate::sandbox::Commands,
    pub rename: Option<(String, String)>,
    /// A chat's system prompt being edited: its ID and the text.
    pub system_prompt: Option<(String, String)>,
    pub delete_chat: Option<String>,
    /// Text a menu asked to put on the clipboard.
    pub copy_text: Option<String>,
    pub rt: tokio::runtime::Handle,
    pub waker: Waker,
    /// Imports and exports running off the window's thread, oldest first:
    /// the word for each (Importing, Exporting) and how many items.
    pub busy: std::collections::VecDeque<(&'static str, usize)>,
    /// The answer being read aloud.
    pub reading: Option<Reading>,
    /// Those jobs' threads, for Lock to wait on.
    jobs: Vec<std::thread::JoinHandle<()>>,
    /// Which unlock this session is: a job's answer that comes after Lock
    /// carries an older one and is dropped.
    epoch: u64,
}

/// An answer read aloud: its chat, the record its turn ends at, and the task.
pub struct Reading {
    pub chat: String,
    pub at: usize,
    pub task: tokio::task::JoinHandle<()>,
}

/// Imports and exports take turns.
static STORE_WORK: std::sync::Mutex<()> = std::sync::Mutex::new(());
/// Counts unlocks, for `Session::epoch`.
static UNLOCKS: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
/// How long Lock waits for store work to reach its next chunk.
const JOBS_FOR: Duration = Duration::from_secs(2);

impl Session {
    /// What an unlocked store shows first.
    pub fn open(vault: Vault, folder: &std::path::Path, rt: &tokio::runtime::Runtime, waker: &Waker) -> anyhow::Result<Self> {
        let store = Arc::new(Store::open(vault)?);
        let id = Arc::new(store.identity()?);
        let pins = store.state().hosts.clone();
        let mut hosts = HashMap::new();
        for pin in pins {
            hosts.insert(pin.fingerprint.clone(), HostView { host: Host::new(&id, pin)?, status: None, models: vec![], recipes: vec![] });
        }
        let first = store.state().chats.first().map(|c| c.id.clone());
        Ok(Session {
            folder: folder.to_path_buf(),
            store,
            id,
            hosts,
            view: first.map(View::Chat).unwrap_or(View::Images),
            chats: HashMap::new(),
            settings: settings::Drawer::default(),
            sidebar: sidebar::Sidebar::default(),
            files: files::FilesView::default(),
            viewer: None,
            images: images::ImagesView::default(),
            translate: translate::TranslateView::default(),
            commands: crate::sandbox::commands(),
            rename: None,
            delete_chat: None,
            copy_text: None,
            system_prompt: None,
            rt: rt.handle().clone(),
            waker: waker.clone(),
            busy: Default::default(),
            jobs: Vec::new(),
            reading: None,
            epoch: UNLOCKS.fetch_add(1, std::sync::atomic::Ordering::SeqCst) + 1,
        })
    }

    /// Runs store work that can take seconds (a 2 GiB drop) off the
    /// window's thread; `done` turns its result into a `Msg`.
    pub fn in_background<R: Send + 'static>(
        &mut self,
        word: &'static str,
        count: usize,
        work: impl FnOnce(&Store, &std::path::Path) -> R + Send + 'static,
        done: impl FnOnce(R) -> Msg + Send + 'static,
    ) {
        self.busy.push_back((word, count));
        self.jobs.retain(|j| !j.is_finished());
        let (store, folder, waker, epoch) = (self.store.clone(), self.folder.clone(), self.waker.clone(), self.epoch);
        self.jobs.push(std::thread::spawn(move || {
            // One at a time, so two drops never pick the same free name.
            let _one = STORE_WORK.lock().unwrap_or_else(|p| p.into_inner());
            let r = work(&store, &folder);
            drop(store);
            waker.send(Msg::Job(epoch, Box::new(done(r))));
        }));
    }
}

/// While a background import or export runs: a row at the foot of the
/// sidebar, over no control, with a spinner, the work and its count.
pub fn busy_row(ui: &mut Ui, busy: &std::collections::VecDeque<(&'static str, usize)>) {
    let Some(&(word, n)) = busy.front() else { return };
    ui.horizontal(|ui| {
        ui.set_height(22.0);
        ui.add_space(10.0);
        ui.spacing_mut().item_spacing.x = 6.0;
        ui.add(egui::Spinner::new().size(12.0));
        ui.label(RichText::new(format!("{word}…")).font(theme::semibold(theme::META)));
        ui.label(widgets::muted(ui, if n == 1 { "1 item".to_string() } else { format!("{n} items") }));
    });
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

impl Drop for Gate {
    fn drop(&mut self) {
        use zeroize::Zeroize;
        self.pass.zeroize();
        self.repeat.zeroize();
    }
}

pub struct App {
    folder: PathBuf,
    rt: tokio::runtime::Runtime,
    rx: Receiver<Msg>,
    waker: Waker,
    landlock_off: bool,
    gate: Gate,
    session: Option<Session>,
    /// When the hosts were last asked for their state.
    asked: Instant,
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

/// Use the host's display name as written, including any slashes or file extensions.
fn model_label(entry: &Value, id: &str) -> String {
    entry["displayName"].as_str().filter(|s| !s.is_empty()).map(str::to_owned).unwrap_or_else(|| short(id))
}

#[test]
fn display_names_leave_the_model_path_intact() {
    let id = "models/qwen.gguf";
    let entry = serde_json::json!({"id": id, "displayName": "Qwen / Work"});
    assert_eq!(model_label(&entry, id), "Qwen / Work");
    assert_eq!(model_label(&serde_json::json!({"id": id}), id), "qwen");
}

/// A quantisation at the end of a file's name ("Q4_K_M", "UD-Q2_K_XL",
/// "IQ2_XXS", "BF16"), as the web's shortModel (web/src/ModelLabel.tsx).
static QUANT: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| {
    regex::Regex::new(r"(?i)[-_.]((?:UD-)?(?:I?Q\d(?:_[A-Z0-9]+)*|BF16|F16|F32|FP8|FP16|MXFP4(?:_MOE)?|NVFP4|AWQ|GPTQ|INT[48]))$")
        .expect("quant pattern")
});
static SHARD: std::sync::LazyLock<regex::Regex> =
    std::sync::LazyLock::new(|| regex::Regex::new(r"-\d{5}-of-\d{5}$").expect("shard pattern"));

/// A model's short name, as the web's: a file's name and quantisation
/// ("DeepSeek V4.1 Flash · IQ2_XXS"), without its folders, extension or
/// shard suffix, dashes as spaces; any other ID's last part as written.
pub fn short(id: &str) -> String {
    if id == "koharu" {
        return "Headless Koharu".into();
    }
    let last = id.rsplit('/').next().filter(|l| !l.is_empty()).unwrap_or(id);
    // Drop a weights suffix, any case.
    let cut = [".gguf", ".safetensors", ".bin"].iter().find_map(|x| {
        let n = last.len().checked_sub(x.len())?;
        (last.is_char_boundary(n) && last[n..].eq_ignore_ascii_case(x)).then_some(n)
    });
    let (stem, file) = match cut {
        Some(0) | None => (last, false),
        Some(n) => (&last[..n], true),
    };
    let stem = SHARD.replace(stem, "");
    let quant = QUANT.captures(&stem).filter(|c| c.get(0).is_some_and(|m| m.start() > 0));
    let base = match &quant {
        Some(c) => &stem[..c.get(0).map_or(stem.len(), |m| m.start())],
        None => &stem[..],
    };
    let name = if file {
        let spaced = base.split(['-', '_']).filter(|w| !w.is_empty()).collect::<Vec<_>>().join(" ");
        if spaced.is_empty() { base.to_string() } else { spaced }
    } else {
        base.to_string()
    };
    match quant.and_then(|c| c.get(1)) {
        Some(q) => format!("{name} · {}", q.as_str()),
        None => name,
    }
}

#[test]
fn short_names_read_as_name_and_quantisation() {
    let split = "lyrica/huggingface/peasantsmith/DeepSeek-V4.1-Flash-1214-Maya-GGUF/Maya-S/DeepSeek-V4.1-Flash-1214-Maya-S-IQ2_XXS-00001-of-00006.gguf";
    assert_eq!(short(split), "DeepSeek V4.1 Flash 1214 Maya S · IQ2_XXS");
    assert_eq!(short("a/Qwen4-35B-A3B-UD-Q4_K_XL.gguf"), "Qwen4 35B A3B · UD-Q4_K_XL");
    assert_eq!(short("models/qwen.gguf"), "qwen");
    assert_eq!(short("gpt-6.1-sol"), "gpt-6.1-sol");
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
                    label: model_label(m, &id),
                    // A host's forget erases llama.cpp slots and vLLM's caches; Maya's and Strata's caches have no erase (host/API.md, "Forget").
                    tip: match keeps_text(m) {
                        Some(e) => format!("{id}\n{}", retention(e)),
                        None => id.clone(),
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

    /// A keyboard selection can skip the tooltip.
    fn retention_notice(&self, ui: &mut Ui, current: Option<&ModelRef>) {
        if let Some(e) = current.and_then(|r| self.model_entry(r)).and_then(keeps_text) {
            ui.label(w::muted(ui, retention(e)));
        }
    }

    pub fn task(&self, key: &str) -> Option<ModelRef> {
        self.store.state().settings.tasks.get(key).cloned()
    }

    /// Why Read aloud can't be used now (its button's tooltip), or None.
    pub fn read_aloud_problem(&self) -> Option<&'static str> {
        match self.task("read_aloud") {
            None => Some("Settings → Models → Read aloud has no model."),
            Some(r) if !self.hosts.contains_key(&r.host) => Some("Read aloud: the model's host isn't paired."),
            Some(r) if self.model_entry(&r).is_none_or(|m| settings::voices(m).is_empty()) => {
                Some("Read aloud: the model isn't on its host now.")
            }
            _ => None,
        }
    }

    /// Who reads aloud, and how (Settings → Models → Read aloud).
    pub fn voice(&self) -> Option<crate::speak::Voice> {
        let r = self.task("read_aloud")?;
        let host = self.hosts.get(&r.host)?.host.clone();
        let voices = settings::voices(self.model_entry(&r)?);
        let st = self.store.state();
        Some(crate::speak::Voice { host, model: r.model, voices, chosen: st.settings.voices.clone(), speed: st.settings.speed })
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
        cc.egui_ctx.add_texture_loader(Arc::new(viewer::Fitted::default()));
        cc.egui_ctx.add_bytes_loader(Arc::new(viewer::Sealed));
        let (tx, rx) = channel();
        let rt = tokio::runtime::Builder::new_multi_thread().worker_threads(2).enable_all().build().expect("a runtime");
        Self {
            folder,
            rt,
            rx,
            waker: Waker { tx, ctx: cc.egui_ctx.clone() },
            landlock_off,
            gate: Gate::default(),
            session: None,
            asked: Instant::now(),
        }
    }

    fn open(&mut self, create: bool) {
        let folder = self.folder.clone();
        let pass = zeroize::Zeroizing::new(std::mem::take(&mut self.gate.pass));
        zeroize::Zeroize::zeroize(&mut self.gate.repeat);
        self.gate.busy = true;
        self.gate.error = None;
        let waker = self.waker.clone();
        std::thread::spawn(move || {
            let r = Vault::folder(&folder).and_then(|dir| if create { Vault::create(dir, &pass) } else { Vault::unlock(dir, &pass) });
            waker.send(Msg::Opened(r.map_err(|e| e.to_string())));
        });
    }

    fn opened(&mut self, ctx: &egui::Context, vault: Vault) {
        let r = Session::open(vault, &self.folder, &self.rt, &self.waker);
        match r {
            Ok(mut s) => {
                if s.store.state().chats.is_empty() {
                    chat::new_chat(&mut s);
                }
                let keys: Vec<String> = s.hosts.keys().cloned().collect();
                for fp in keys {
                    refresh(&self.rt, &self.waker, &s, &fp);
                }
                self.asked = Instant::now();
                self.session = Some(s);
                self.gate = Gate::default();
            }
            Err(e) => self.gate.error = Some(e.to_string()),
        }
        ctx.request_repaint();
    }

    /// Closes the store. Everything that could still reach a host or the
    /// store stops first (chat replies, Images, Translate), so nothing new
    /// lands on a host after it forgets; then every host is asked to
    /// forget at once, under one deadline; then the key and every
    /// decrypted picture the window holds go.
    pub fn lock(&mut self, ctx: &egui::Context) {
        if let Some(mut s) = self.session.take() {
            settings::flush_system(&mut s);
            // Each reply ends as Stop ends it, with what it wrote saved. A command's
            // question is held until then: dropped, it would read as declined.
            let (replies, _asks): (Vec<_>, Vec<_>) = s
                .chats
                .values_mut()
                .filter_map(|c| c.live.take())
                .map(|mut l| {
                    let _ = l.stop.take().map(|stop| stop.send(()));
                    (l.task, l.ask)
                })
                .unzip();
            let mut tasks: Vec<tokio::task::JoinHandle<()>> = Vec::new();
            tasks.extend(s.images.task.take());
            tasks.extend(s.translate.task.take());
            tasks.extend(s.reading.take().map(|r| r.task));
            s.store.close();
            // Store work stops at its next chunk; wait for it, so no thread holds the key past Lock.
            let until = Instant::now() + JOBS_FOR;
            for j in std::mem::take(&mut s.jobs) {
                while !j.is_finished() && Instant::now() < until {
                    std::thread::sleep(Duration::from_millis(10));
                }
                if j.is_finished() {
                    let _ = j.join();
                }
            }
            crate::tools::forget_scans();
            crate::slots::forget();
            let hosts: Vec<Host> = s.hosts.values().map(|h| h.host.clone()).collect();
            drop(s);
            self.rt.block_on(teardown(replies, tasks, hosts.into_iter().map(|h| async move { h.forget().await.map(|_| ()) }), FORGET_FOR));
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
            Msg::Paired(asked, r) => settings::paired(s, &self.rt, &self.waker, asked, r),
            Msg::Chat(id, e) => chat::event(s, &self.rt, &self.waker, &id, e),
            Msg::Images(m) => images::handle(s, m),
            Msg::Translate(job, m) => translate::handle(s, job, m),
            Msg::PassChanged(r) => settings::pass_changed(s, r),
            Msg::StillPaired(name) => s.settings.still_paired.push(name),
            Msg::Search(q, hits) => sidebar::found(s, q, hits),
            Msg::ReadAloud(chat, r) => chat::read_out(s, &chat, r),
            Msg::Job(epoch, m) => {
                if epoch == s.epoch {
                    self.handle(ctx, *m);
                }
            }
            Msg::Dropped(at, r) => {
                s.busy.pop_front();
                match at {
                    Dropped::Files => files::dropped(s, r),
                    Dropped::Chat(id) => chat::dropped(s, &id, r),
                    Dropped::Images => images::dropped(s, r),
                    Dropped::Translate => translate::dropped(s, r),
                }
            }
            Msg::Exported(r) => {
                s.busy.pop_front();
                files::exported(s, r);
            }
            Msg::Imported(r) => {
                s.busy.pop_front();
                files::imported(s, r);
            }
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
        let folder = self.folder.display().to_string();
        if let Some(s) = self.session.as_mut() {
            sidebar::show(s, ui, &folder, &self.waker);
        }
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
                    let b = egui::Button::new(RichText::new("Delete").color(c.panel).font(theme::semibold(theme::BODY)))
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

/// How often every paired host is asked for its state.
const ASK_EVERY: Duration = Duration::from_secs(30);

/// Fetches a host's status, models and recipes.
pub fn refresh(rt: &tokio::runtime::Runtime, waker: &Waker, s: &Session, fp: &str) {
    ask(rt, waker, s, fp, true);
}

/// Fetches a host's status and, with `lists`, its models and recipes.
fn ask(rt: &tokio::runtime::Runtime, waker: &Waker, s: &Session, fp: &str, lists: bool) {
    let Some(h) = s.hosts.get(fp) else { return };
    let host = h.host.clone();
    let (waker, fp) = (waker.clone(), fp.to_string());
    rt.spawn(async move {
        let st = host.status().await.map_err(|e| e.to_string());
        let up = lists && st.is_ok();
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
    // One line, cut with … at whatever width the sidebar is dragged to.
    let font = if on { theme::semibold(theme::BODY) } else { egui::FontId::proportional(theme::BODY) };
    let mut job = egui::text::LayoutJob::simple_singleline(label.to_string(), font, c.fg);
    job.wrap = egui::text::TextWrapping::truncate_at_width(rect.right() - x - 24.0);
    let galley = ui.painter().layout_job(job);
    let cut = galley.elided;
    ui.painter().galley(egui::pos2(x, rect.center().y - galley.size().y / 2.0), galley, c.fg);
    // A cut name shows whole on hover, as the chat header's title does.
    if cut { r.on_hover_text(label) } else { r }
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
        // A host turned on or off after Unlock shows as it is, and one that is
        // back lists its models again.
        if self.asked.elapsed() >= ASK_EVERY
            && let Some(s) = &self.session
        {
            self.asked = Instant::now();
            for (fp, h) in &s.hosts {
                let known = matches!(h.status, Some(Ok(_))) && !h.models.is_empty();
                ask(&self.rt, &self.waker, s, fp, !known);
            }
        }
        ctx.request_repaint_after(ASK_EVERY.saturating_sub(self.asked.elapsed()));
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
        viewer::tidy(&ctx);
    }

    fn on_exit(&mut self, _gl: Option<&eframe::glow::Context>) {
        let ctx = self.waker.ctx.clone();
        self.lock(&ctx);
        // Dropped, the runtime waits for its blocking threads, and a slow name lookup runs on one.
        if let Ok(empty) = tokio::runtime::Builder::new_current_thread().build() {
            std::mem::replace(&mut self.rt, empty).shutdown_background();
        }
    }
}

#[cfg(test)]
pub mod tests {
    use super::*;
    use std::sync::Mutex;

    /// An unlocked session on a new store, and what its work sends back.
    pub fn session(rt: &tokio::runtime::Runtime) -> (tempfile::TempDir, Session, Waker, Receiver<Msg>) {
        let dir = tempfile::tempdir().unwrap();
        let vault = Vault::create(Vault::folder(dir.path()).unwrap(), "pass").unwrap();
        let (tx, rx) = channel();
        let waker = Waker { tx, ctx: egui::Context::default() };
        let mut s = Session::open(vault, dir.path(), rt, &waker).unwrap();
        chat::new_chat(&mut s);
        (dir, s, waker, rx)
    }

    /// Lock: every reply, Images and Translate job has stopped (and let go
    /// of its connection) before any host is asked to forget, and the hosts
    /// are asked side by side, so three that don't answer cost one deadline.
    #[tokio::test]
    async fn lock_stops_the_work_before_the_hosts_forget_together() {
        struct Gone(&'static str, Arc<Mutex<Vec<String>>>);
        impl Drop for Gone {
            fn drop(&mut self) {
                self.1.lock().unwrap().push(format!("stopped {}", self.0));
            }
        }
        let log = Arc::new(Mutex::new(Vec::new()));
        // A reply told to stop saves what it wrote; one that doesn't end is cut off.
        let (stop, stopped) = tokio::sync::oneshot::channel::<()>();
        let (saves, stuck) = (log.clone(), Gone("stuck", log.clone()));
        let replies = vec![
            tokio::spawn(async move {
                let _ = stopped.await;
                saves.lock().unwrap().push("stopped and saved".into());
            }),
            tokio::spawn(async move {
                let _g = stuck;
                std::future::pending::<()>().await;
            }),
        ];
        let tasks: Vec<_> = ["images", "translate"]
            .into_iter()
            .map(|n| {
                let g = Gone(n, log.clone());
                tokio::spawn(async move {
                    let _g = g;
                    std::future::pending::<()>().await;
                })
            })
            .collect();
        tokio::task::yield_now().await;
        let forgets = (0..3).map(|i| {
            let log = log.clone();
            async move {
                log.lock().unwrap().push(format!("forget {i}"));
                // A host that doesn't answer.
                std::future::pending::<anyhow::Result<()>>().await
            }
        });
        let t = Instant::now();
        stop.send(()).unwrap();
        teardown(replies, tasks, forgets, Duration::from_millis(300)).await;
        assert!(t.elapsed() < Duration::from_millis(900), "one deadline for all hosts: {:?}", t.elapsed());
        let log = log.lock().unwrap();
        assert_eq!(log.len(), 7, "{log:?}");
        assert!(log[..4].iter().all(|l| l.starts_with("stopped")) && log.iter().any(|l| l == "stopped and saved"), "{log:?}");
        assert!(log[4..].iter().all(|l| l.starts_with("forget")), "{log:?}");
    }

    #[test]
    fn maya_and_vllm_models_carry_the_retention_notice() {
        let m = |v: Value| keeps_text(&v);
        assert_eq!(m(serde_json::json!({ "server": "vllm" })), Some("vLLM"));
        assert_eq!(m(serde_json::json!({ "server": "vllm", "forgets": true })), None);
        assert_eq!(m(serde_json::json!({ "server": "llamacpp", "engine": "maya" })), Some("Maya"));
        assert_eq!(m(serde_json::json!({ "server": "llamacpp", "engine": "strata" })), Some("Strata"));
        assert_eq!(m(serde_json::json!({ "server": "llamacpp" })), None);
    }
}
