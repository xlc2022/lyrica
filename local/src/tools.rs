//! The coding tools a chat model may call (the brief's "Coding tools"):
//! list, read, search, write, edit, run, image, and read_text and
//! translate (the web's image read and translate). Every path is a store path;
//! nothing here touches the disk except through the sealed store.

use std::collections::{BTreeMap, HashMap};
use std::sync::Arc;
use std::time::Duration;

use anyhow::{Result, anyhow, bail};
use serde_json::{Value, json};
use tokio::sync::oneshot;

use crate::agent::Event;
use crate::host::Host;
use crate::sandbox::{self, RunLimits};
use crate::state::{ModelRef, RunApproval, Store};

pub const LIST_MAX: usize = 1000;
/// Most bytes one tool result gives the model, as the web's read and bash
/// (Pi's `DEFAULT_MAX_BYTES`), and less for a small context (`result_max`).
pub const RESULT_MAX: usize = 50 * 1024;
pub const SEARCH_MAX: usize = 200;

/// The most one result holds for a model with a context of `window` tokens:
/// a quarter of it, at about four bytes a token.
pub fn result_max(window: Option<u64>) -> usize {
    window.map_or(RESULT_MAX, |w| RESULT_MAX.min(w as usize))
}

/// `text` cut to `max` bytes at a line's end, and said so.
fn capped(mut text: String, max: usize) -> String {
    if text.len() > max {
        let cut = text.floor_char_boundary(max);
        text.truncate(text[..cut].rfind('\n').unwrap_or(cut));
        text.push_str(&format!("\n[cut at {} KiB]", max.div_ceil(1024)));
    }
    text
}

/// The most a `run` copies into its sandbox.
pub const RUN_FILES_MAX: u64 = 512 << 20;

pub struct Output {
    pub text: String,
    pub images: Vec<String>,
}

impl From<String> for Output {
    fn from(text: String) -> Self {
        Self { text, images: vec![] }
    }
}

/// What the tools may use for one turn.
#[derive(Clone)]
pub struct Tools {
    pub store: Arc<Store>,
    pub hosts: HashMap<String, Host>,
    pub approval: RunApproval,
    /// Whether this machine can make the sandbox's namespaces.
    pub can_run: bool,
    pub fast_images: Option<ModelRef>,
    pub quality_images: Option<ModelRef>,
    pub image_edits: Option<ModelRef>,
    pub image_upscale: Option<ModelRef>,
    /// The Image translation pipeline (Headless Koharu) and the Look at
    /// images model that reads a picture's lines.
    pub image_translation: Option<ModelRef>,
    pub vision: Option<ModelRef>,
    /// How the Look at images model is asked (refusal ablation, thinking).
    pub vision_how: crate::agent::Plain,
    /// The chat's own model sees pictures: `read` gives it the picture.
    pub sees: bool,
    /// Most bytes one result gives the model (`result_max`).
    pub result_max: usize,
}

/// SeedVR2's colour matching (core/src/models/images.ts, `COLOR_MATCH`).
const COLOR_MATCH: [&str; 6] = ["lab", "wavelet", "wavelet_adaptive", "hsv", "adain", "none"];
/// Most pictures one `look` takes (the web's look takes 4 files).
const MAX_LOOK: usize = 4;
/// extension/src/vision.ts, `NO_VISION`.
pub const NO_VISION: &str = "You can't see this image: your model has no vision and no vision model is set up to look for you. Don't describe it or say you checked it. Say you couldn't look.";

fn is_picture(path: &str) -> bool {
    mime(path).starts_with("image/")
}

/// How long a host keeps a reading (host/API.md, Koharu `read`).
const SCAN_FOR: Duration = Duration::from_secs(15 * 60);

/// The last reading of each picture: its host, the host's scan id, its
/// line count and when. Ids and numbers only, never the lines' text.
type Scan = (String, String, u64, std::time::Instant);
static SCANS: std::sync::LazyLock<std::sync::Mutex<HashMap<String, Scan>>> = std::sync::LazyLock::new(Default::default);

/// Drops every reading on Lock: they name the store's pictures.
pub fn forget_scans() {
    SCANS.lock().unwrap_or_else(|p| p.into_inner()).clear();
}

pub fn mime(path: &str) -> &'static str {
    match path.rsplit_once('.').map(|(_, e)| e.to_ascii_lowercase()).as_deref() {
        Some("png") => "image/png",
        Some("jpg" | "jpeg") => "image/jpeg",
        Some("webp") => "image/webp",
        Some("gif") => "image/gif",
        Some("mp4" | "m4v") => "video/mp4",
        Some("mov") => "video/quicktime",
        Some("webm") => "video/webm",
        _ => "application/octet-stream",
    }
}

fn s<'a>(args: &'a Value, key: &str) -> Result<&'a str> {
    args[key].as_str().ok_or_else(|| anyhow!("`{key}` is required."))
}

/// `YYYYMMDD-HHMMSS` in UTC, for image names.
pub fn stamp(secs: u64) -> String {
    let days = (secs / 86400) as i64;
    let rem = secs % 86400;
    // Civil date from days since 1970-01-01 (H. Hinnant's algorithm).
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = yoe + era * 400 + i64::from(m <= 2);
    format!("{y:04}{m:02}{d:02}-{:02}{:02}{:02}", rem / 3600, rem / 60 % 60, rem % 60)
}

impl Tools {
    /// The tools as OpenAI function definitions. `run` and `image` are
    /// left out where they can't work, so the model isn't offered them.
    pub fn schema(&self) -> Value {
        let mut list = vec![
            tool(
                "list",
                "Files under a folder of the workspace, with sizes.",
                json!({
                "path": { "type": "string", "description": "Folder; empty for all." } }),
                &[],
            ),
            tool(
                "read",
                "A text file, or lines of it. A picture (PNG, JPEG, WebP, GIF) is shown to you, if your model sees pictures.",
                json!({
                "path": { "type": "string" },
                "from": { "type": "integer", "description": "First line, from 1." },
                "to": { "type": "integer", "description": "Last line." } }),
                &["path"],
            ),
            tool(
                "search",
                "Lines matching a regular expression (Rust syntax) in files under a folder.",
                json!({
                "pattern": { "type": "string" },
                "path": { "type": "string", "description": "Folder; empty for all." } }),
                &["pattern"],
            ),
            tool(
                "write",
                "Writes a whole file, replacing it if it exists.",
                json!({
                "path": { "type": "string" }, "content": { "type": "string" } }),
                &["path", "content"],
            ),
            tool(
                "edit",
                "Replaces one exact string in a file. Fails if it occurs zero or several times.",
                json!({
                "path": { "type": "string" }, "old": { "type": "string" }, "new": { "type": "string" } }),
                &["path", "old", "new"],
            ),
        ];
        if self.vision.is_some() {
            list.push(tool(
                "look",
                "Look at workspace pictures your model can't see: the Look at images model answers your question about them in words. At most 4 pictures (PNG, JPEG, WebP or GIF). Ask exactly what you need, such as \"describe this photo\" or \"read all the text\".",
                json!({
                "paths": { "type": "array", "items": { "type": "string" }, "maxItems": MAX_LOOK, "description": "The pictures, at most 4." },
                "question": { "type": "string", "description": "What you need to know about them." } }),
                &["paths", "question"],
            ));
        }
        if self.can_run {
            list.push(tool("run", "Runs a shell command on a copy of a workspace folder, with no network, for at most 2 minutes. Files it makes or changes are saved back.", json!({
                "command": { "type": "string" },
                "path": { "type": "string", "description": "Folder copied in as the working folder; empty for all." } }), &["command"]));
        }
        let makes = self.fast_images.is_some() || self.quality_images.is_some();
        let actions: Vec<&str> = [("create", makes), ("edit", self.image_edits.is_some()), ("upscale", self.image_upscale.is_some())]
            .into_iter()
            .filter_map(|(a, on)| on.then_some(a))
            .collect();
        if !actions.is_empty() {
            // As the web's image tool (extension/src/images.ts): one object, each field naming the actions that take it.
            list.push(tool(
                "image",
                "Makes an image from a prompt, edits a workspace image, or upscales one. Saves the result in images/.",
                json!({
                "action": { "type": "string", "enum": actions },
                "prompt": { "type": "string", "description": "For create: what to draw, as one detailed paragraph." },
                "negativePrompt": { "type": "string", "maxLength": 4096, "description": "For create and edit: omit to use the recipe, set text to exclude what they ask, or send an empty string to clear it." },
                "tier": { "type": "string", "enum": ["fast", "quality"], "description": "For create: fast (the default), or quality when the image matters: a finished picture, a portrait, something to keep." },
                "image": { "type": "string", "description": "For edit and upscale: the image's path." },
                "instruction": { "type": "string", "description": "For edit: the change, and what stays the same. The edited image is image 1; references are image 2 and on." },
                "mask": { "type": "string", "description": "For edit: a mask image's path, white where it may change." },
                "replace": { "type": "boolean", "description": "For a masked edit: true when what's under the mask becomes something new; omit when it changes what's there." },
                "references": { "type": "array", "items": { "type": "string" }, "maxItems": 16, "description": "For create and edit: reference images' paths." },
                "size": { "type": "object", "properties": { "width": { "type": "integer" }, "height": { "type": "integer" } }, "description": "For create: exact pixels." },
                "scale": { "type": "number", "minimum": 1, "maximum": 4, "description": "For upscale: the factor." },
                "maxSize": { "type": "integer", "minimum": 256, "maximum": 8192, "description": "For upscale: the longest side's limit." },
                "colorMatch": { "type": "string", "enum": COLOR_MATCH, "description": "For upscale: how the result's colours are matched to the original; omit for the model's own." } }),
                &["action"],
            ));
        }
        if self.image_translation.is_some() {
            list.push(tool(
                "read_text",
                "Reads the text in a workspace picture, in reading order, as numbered lines; translate then letters them. A comic page is read by the translation pipeline; any other picture's lines by the Look at images model.",
                json!({
                "image": { "type": "string" },
                "as": { "type": "string", "enum": ["comic", "picture"], "description": "comic for a comic or manga page; picture for anything else with text in it (a sign, a document, a screenshot)." } }),
                &["image", "as"],
            ));
            list.push(tool(
                "translate",
                "Letters your translations into the picture last read with read_text, by line number, and saves the result.",
                json!({
                "image": { "type": "string" },
                "language": { "type": "string", "description": "The language your translations are in, as a tag (en, zh, zh-Hant, ja); it picks the typeface. Latin, Cyrillic, Greek, Chinese and Japanese can be lettered; in any other script (Korean), give the translation as text instead." },
                "lines": { "type": "array", "items": { "type": "object", "properties": {
                    "line": { "type": "integer" }, "to": { "type": "string" },
                    "size": { "type": "integer", "description": "Only to fix a line: its size in pixels." },
                    "fit": { "type": "string", "enum": ["shrink", "none"], "description": "Only to fix a line: shrink keeps it inside its balloon." } },
                    "required": ["line", "to"] },
                    "description": "Each line to change, with your translation. Leave out lines already in the target language, numbers and names that stay as they are." } }),
                &["image", "language", "lines"],
            ));
        }
        Value::Array(list)
    }

    pub async fn call(&self, name: &str, args: &str, events: &(impl Fn(Event) + Send + Sync)) -> Result<Output> {
        let args: Value = if args.trim().is_empty() {
            json!({})
        } else {
            serde_json::from_str(args).map_err(|_| anyhow!("The arguments aren't JSON."))?
        };
        match name {
            "list" => self.list(&args).map(|t| capped(t, self.result_max).into()),
            "read" => {
                let path = s(&args, "path")?;
                if is_picture(path) {
                    return self.read_picture(path);
                }
                self.read(&args).map(Output::from)
            }
            "look" => self.look(&args).await.map(Output::from),
            "search" => self.search(&args).map(|t| capped(t, self.result_max).into()),
            "write" => {
                let path = s(&args, "path")?;
                let content = s(&args, "content")?;
                self.store.write_file(path, content.as_bytes())?;
                Ok(format!("Wrote {path} ({} bytes).", content.len()).into())
            }
            "edit" => self.edit(&args).map(Output::from),
            "run" if self.can_run => self.run(&args, events).await.map(Output::from),
            "image" => self.image(&args, events).await,
            "read_text" if self.image_translation.is_some() => self.read_text(&args).await.map(Output::from),
            "translate" if self.image_translation.is_some() => self.translate(&args).await,
            _ => {
                let have: Vec<String> = self
                    .schema()
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(|t| t["function"]["name"].as_str().map(String::from))
                    .collect();
                bail!("There is no {name} tool. Your tools: {}.", have.join(", "))
            }
        }
    }

    fn folder(args: &Value) -> Result<String> {
        let p = args["path"].as_str().unwrap_or("").trim_matches('/').to_string();
        if !p.is_empty() {
            sandbox::check_rel(&p)?;
        }
        Ok(p)
    }

    fn list(&self, args: &Value) -> Result<String> {
        let files = self.store.list(&Self::folder(args)?);
        if files.is_empty() {
            return Ok("No files.".into());
        }
        let mut out: Vec<String> = files.iter().take(LIST_MAX).map(|(p, n)| format!("{p}\t{n}")).collect();
        if files.len() > LIST_MAX {
            out.push(format!("… and {} more", files.len() - LIST_MAX));
        }
        Ok(out.join("\n"))
    }

    /// `read` on a picture: shown to a model that sees, else a pointer to
    /// `look` (the web's read does the same, extension/src/vision.ts).
    fn read_picture(&self, path: &str) -> Result<Output> {
        if !self.store.state().files.contains_key(path) {
            bail!("No file {path}");
        }
        if self.sees {
            return Ok(Output { text: format!("{path} is shown below."), images: vec![path.to_string()] });
        }
        if self.vision.is_some() {
            bail!("You can't see {path} yourself: ask look about it.");
        }
        bail!("{NO_VISION}")
    }

    /// The web's look: the Look at images model answers a question about
    /// pictures in words.
    async fn look(&self, args: &Value) -> Result<String> {
        use base64::Engine;
        let question = s(args, "question")?.trim();
        if question.is_empty() {
            bail!("Say what you need to know about them.");
        }
        let mut paths: Vec<&str> = args["paths"].as_array().into_iter().flatten().filter_map(|p| p.as_str()).collect();
        paths.dedup();
        if paths.is_empty() {
            bail!("Give paths.");
        }
        if paths.len() > MAX_LOOK {
            bail!("Give at most {MAX_LOOK} paths.");
        }
        let (h, m) = self.pick(self.vision.as_ref(), "vision")?;
        let mut content = vec![json!({ "type": "text", "text": question })];
        for p in paths {
            if !is_picture(p) {
                bail!("{p} isn't a picture.");
            }
            let bytes = self.store.read_file(p)?;
            let b64 = zeroize::Zeroizing::new(base64::engine::general_purpose::STANDARD.encode(&*bytes));
            content.push(json!({ "type": "text", "text": p }));
            content.push(json!({ "type": "image_url", "image_url": { "url": format!("data:{};base64,{}", mime(p), b64.as_str()) } }));
        }
        let answer = crate::agent::answer(&h, &m, json!([{ "role": "user", "content": content }]), &self.vision_how, &token()).await?;
        Ok(answer.trim().to_string())
    }

    fn read(&self, args: &Value) -> Result<String> {
        let (path, max) = (s(args, "path")?, self.result_max);
        let bytes = self.store.read_file(path)?;
        let text = std::str::from_utf8(&bytes).map_err(|_| anyhow!("{path} isn't text."))?;
        let from = args["from"].as_u64().unwrap_or(1).max(1) as usize;
        let to = args["to"].as_u64().map(|t| t as usize).unwrap_or(usize::MAX);
        let mut out = String::new();
        for (i, line) in text.lines().enumerate().skip(from - 1) {
            if i + 1 > to {
                break;
            }
            if out.is_empty() && line.len() > max {
                // Longer than one answer by itself: its start is all that can be shown.
                out.push_str(&line[..line.floor_char_boundary(max)]);
                out.push_str(&format!("\n[line {} cut at {} KiB]", i + 1, max.div_ceil(1024)));
                if text.lines().nth(i + 1).is_some() {
                    out.push_str(&format!("\n[read on from line {}]", i + 2));
                }
                break;
            }
            if out.len() + line.len() > max {
                out.push_str(&format!("[cut at {} KiB; read from line {}]", max.div_ceil(1024), i + 1));
                break;
            }
            out.push_str(line);
            out.push('\n');
        }
        Ok(out)
    }

    fn search(&self, args: &Value) -> Result<String> {
        let re = regex::RegexBuilder::new(s(args, "pattern")?).size_limit(1 << 20).build().map_err(|_| anyhow!("Not a pattern."))?;
        let mut hits = Vec::new();
        for (path, _) in self.store.list(&Self::folder(args)?) {
            let Ok(bytes) = self.store.read_file(&path) else {
                continue;
            };
            let Ok(text) = std::str::from_utf8(&bytes) else {
                continue;
            };
            for (i, line) in text.lines().enumerate() {
                if re.is_match(line) {
                    let line: String = line.chars().take(300).collect();
                    hits.push(format!("{path}:{}: {line}", i + 1));
                    if hits.len() == SEARCH_MAX {
                        hits.push(format!("[first {SEARCH_MAX} matches]"));
                        return Ok(hits.join("\n"));
                    }
                }
            }
        }
        Ok(if hits.is_empty() { "No matches.".into() } else { hits.join("\n") })
    }

    fn edit(&self, args: &Value) -> Result<String> {
        let path = s(args, "path")?;
        let (old, new) = (s(args, "old")?, s(args, "new")?);
        if old.is_empty() {
            bail!("`old` is empty.");
        }
        let bytes = self.store.read_file(path)?;
        let text = std::str::from_utf8(&bytes).map_err(|_| anyhow!("{path} isn't text."))?;
        // `read` shows lines without their endings: in a file with Windows
        // ones, `old` is looked for with them, and `new` gets them too.
        let crlf = |s: &str| s.replace("\r\n", "\n").replace('\n', "\r\n");
        let (old_crlf, new_crlf) = (crlf(old), crlf(new));
        let windows = text.find('\n').is_some_and(|i| text[..i].ends_with('\r')) && text.contains(&old_crlf);
        let (old, new) = if windows || !text.contains(old) { (&old_crlf[..], &new_crlf[..]) } else { (old, new) };
        match text.matches(old).count() {
            0 => bail!("`old` isn't in {path}."),
            1 => {}
            n => bail!("`old` occurs {n} times in {path}; give more of the text around it."),
        }
        self.store.write_file(path, text.replacen(old, new, 1).as_bytes())?;
        Ok(format!("Edited {path}."))
    }

    async fn run(&self, args: &Value, events: &(impl Fn(Event) + Send + Sync)) -> Result<String> {
        let command = s(args, "command")?.to_string();
        let folder = Self::folder(args)?;
        if self.store.state().files.contains_key(&folder) {
            bail!("{folder} is a file; path is the folder to run in.");
        }
        if self.approval == RunApproval::Ask {
            let (tx, rx) = oneshot::channel();
            events(Event::Ask { command: command.clone(), answer: tx });
            if !rx.await.unwrap_or(false) {
                bail!("The operator declined this command.");
            }
        }
        let mut files = BTreeMap::new();
        let mut total = 0;
        let exec = |path: &str| self.store.state().files.get(path).is_some_and(|f| f.exec);
        for (path, size) in self.store.list(&folder) {
            total += size;
            if total > RUN_FILES_MAX {
                bail!("The folder is over {} MiB; run in a smaller one.", RUN_FILES_MAX >> 20);
            }
            let rel = if folder.is_empty() { path.clone() } else { path[folder.len() + 1..].to_string() };
            files.insert(rel, sandbox::RunFile { data: self.store.read_file(&path)?.to_vec(), exec: exec(&path) });
        }
        // Stop, Lock and Quit drop this turn, and the command ends with it.
        struct Ends(sandbox::Stop);
        impl Drop for Ends {
            fn drop(&mut self) {
                self.0.stop();
            }
        }
        let ends = Ends(sandbox::Stop::default());
        let stop = ends.0.clone();
        let limits = RunLimits { output_cap: self.result_max, ..Default::default() };
        let res = tokio::task::spawn_blocking(move || sandbox::run(&files, &command, &limits, &stop)).await??;
        self.store.apply_run(&folder, &res.deleted, &res.changed)?;
        let mut out = res.output;
        if res.timed_out {
            out.push_str("\n[stopped: time limit]");
        } else if let Some(c) = res.code.filter(|c| *c != 0) {
            out.push_str(&format!("\n[exit code {c}]"));
        }
        if !res.changed.is_empty() || !res.deleted.is_empty() {
            out.push_str(&format!("\n[{} files saved, {} deleted]", res.changed.len(), res.deleted.len()));
        }
        Ok(out)
    }

    async fn image(&self, args: &Value, events: &(impl Fn(Event) + Send + Sync)) -> Result<Output> {
        use base64::Engine;
        let b64 = |path: &str| -> Result<String> { Ok(base64::engine::general_purpose::STANDARD.encode(&*self.store.read_file(path)?)) };
        let references = || -> Result<Vec<String>> {
            args["references"].as_array().into_iter().flatten().take(16).map(|p| b64(p.as_str().unwrap_or(""))).collect()
        };
        let action = args["action"].as_str().unwrap_or(if args["image"].is_string() { "edit" } else { "create" });
        let (task, target) = match action {
            "create" if args["tier"] == "quality" => ("quality_images", self.quality_images.as_ref().or(self.fast_images.as_ref())),
            "create" => ("fast_images", self.fast_images.as_ref().or(self.quality_images.as_ref())),
            "edit" => ("image_edits", self.image_edits.as_ref()),
            "upscale" => ("image_upscale", self.image_upscale.as_ref()),
            other => bail!("The image tool can't {other}: its actions are create, edit and upscale."),
        };
        let (host, recipe) = self.pick(target, task)?;
        let mut body = json!({ "recipe": recipe });
        if action != "upscale"
            && let Some(text) = args["negativePrompt"].as_str()
        {
            body["negativePrompt"] = json!(text);
        }
        let pngs = match action {
            "create" => {
                body["prompt"] = json!(s(args, "prompt")?);
                for k in ["width", "height"] {
                    if let Some(v) = args["size"][k].as_u64() {
                        body[k] = json!(v.clamp(256, 2048) / 16 * 16);
                    }
                }
                let refs = references()?;
                if !refs.is_empty() {
                    body["references"] = json!(refs);
                }
                image_job(&host, "create", body, events).await?
            }
            "edit" => {
                body["prompt"] =
                    json!(args["instruction"].as_str().or(args["prompt"].as_str()).ok_or_else(|| anyhow!("Missing instruction."))?);
                body["image"] = json!(b64(s(args, "image")?)?);
                if let Some(m) = args["mask"].as_str() {
                    body["mask"] = json!(b64(m)?);
                    if args["replace"] == true {
                        body["replace"] = json!(true);
                    }
                }
                let refs = references()?;
                if !refs.is_empty() {
                    body["references"] = json!(refs);
                }
                image_job(&host, "edit", body, events).await?
            }
            _ => {
                body["image"] = json!(b64(s(args, "image")?)?);
                if let Some(x) = args["scale"].as_f64() {
                    body["scale"] = json!(x.clamp(1.0, 4.0));
                }
                if let Some(x) = args["maxSize"].as_u64() {
                    body["maxSize"] = json!(x.clamp(256, 8192));
                }
                if let Some(c) = args["colorMatch"].as_str().filter(|c| COLOR_MATCH.contains(c)) {
                    body["colorMatch"] = json!(c);
                }
                image_job(&host, "upscale", body, events).await?
            }
        };
        let stem = format!("images/{}", stamp(crate::state::now()));
        let mut saved = Vec::new();
        for png in pngs {
            saved.push(self.store.write_new_file(&format!("{stem}.png"), &png)?);
        }
        Ok(Output { text: format!("Saved {}.", saved.join(", ")), images: saved })
    }
}

impl Tools {
    fn pick(&self, r: Option<&ModelRef>, task: &str) -> Result<(Host, String)> {
        let what = crate::state::task_name(task);
        let r = r.ok_or_else(|| anyhow!("Settings → Models → {what} has no model. Tell them; no other model stands in."))?;
        let h = self.hosts.get(&r.host).ok_or_else(|| anyhow!("{what}: the model's host isn't paired."))?;
        Ok((h.clone(), r.model.clone()))
    }

    /// The web's image `read`: the pipeline finds the lines, and for a
    /// picture the Look at images model reads each one's crop.
    async fn read_text(&self, args: &Value) -> Result<String> {
        use base64::Engine;
        let path = s(args, "image")?;
        let picture = args["as"].as_str() == Some("picture");
        let (koharu, _) = self.pick(self.image_translation.as_ref(), "image_translation")?;
        let reader = if picture { Some(self.pick(self.vision.as_ref(), "vision")?) } else { None };
        let bytes = self.store.read_file(path)?;
        let b64 = base64::engine::general_purpose::STANDARD;
        let read =
            koharu.koharu_read(json!({ "image": b64.encode(&*bytes), "as": if picture { "picture" } else { "comic" } }), &token()).await?;
        let lines = read["lines"].as_array().cloned().unwrap_or_default();
        let scan = read["scan"].as_str().unwrap_or("").to_string();
        {
            let mut scans = SCANS.lock().unwrap_or_else(|p| p.into_inner());
            scans.retain(|_, v| v.3.elapsed() < SCAN_FOR);
            scans.insert(path.to_string(), (koharu.pin.fingerprint.clone(), scan, lines.len() as u64, std::time::Instant::now()));
        }
        if lines.is_empty() {
            return Ok(format!("No text found in {path}."));
        }
        let mut out = Vec::new();
        for l in &lines {
            let text = match (l["text"].as_str(), l["crop"].as_str(), &reader) {
                (Some(t), _, _) => t.to_string(),
                (None, Some(crop), Some((h, m))) => {
                    let msg = json!([{ "role": "user", "content": [
                        { "type": "text", "text": "Write out the text in this image exactly. Answer with the text only." },
                        { "type": "image_url", "image_url": { "url": format!("data:image/png;base64,{crop}") } } ] }]);
                    crate::agent::answer(h, m, msg, &self.vision_how, &token()).await?.trim().to_string()
                }
                _ => String::new(),
            };
            let facts: Vec<&str> = [
                l["vertical"].as_bool().unwrap_or(false).then_some("vertical"),
                (l["kind"] == "sfx").then_some("sound effect"),
                l["language"].as_str(),
            ]
            .into_iter()
            .flatten()
            .collect();
            let facts = if facts.is_empty() { String::new() } else { format!(" {}", facts.join(", ")) };
            out.push(format!("{}.{facts}: {}", l["line"].as_u64().unwrap_or(0), serde_json::to_string(&text)?));
        }
        Ok(format!(
            "{} line{} in {path}, in reading order:\n{}\nThe reader can misread: fix a line from what you see before you translate it. Then call translate with this image and lines by number; this reading is kept for 15 minutes.",
            lines.len(),
            if lines.len() == 1 { "" } else { "s" },
            out.join("\n")
        ))
    }

    /// The web's image `translate`: the lines go back to the pipeline that
    /// read the picture, which letters them in.
    async fn translate(&self, args: &Value) -> Result<Output> {
        let path = s(args, "image")?;
        let held = SCANS.lock().unwrap_or_else(|p| p.into_inner()).get(path).cloned().filter(|v| v.3.elapsed() < SCAN_FOR);
        let Some((fp, scan, count, _)) = held else {
            bail!("Read {path} first (read_text), then translate its numbered lines.");
        };
        let koharu = self.hosts.get(&fp).ok_or_else(|| anyhow!("The host that read {path} isn't paired."))?;
        let language = s(args, "language")?;
        let lines: Vec<Value> = args["lines"]
            .as_array()
            .ok_or_else(|| anyhow!("lines is a list of {{line, to}}."))?
            .iter()
            .map(|l| {
                let mut o = json!({ "line": l["line"], "to": l["to"].as_str().unwrap_or("").trim() });
                for k in ["size", "fit"] {
                    if !l[k].is_null() {
                        o[k] = l[k].clone();
                    }
                }
                o
            })
            .collect();
        let beyond: Vec<String> = lines.iter().filter_map(|l| l["line"].as_u64()).filter(|n| *n > count).map(|n| n.to_string()).collect();
        if !beyond.is_empty() {
            bail!("{path} has lines 1 to {count}; there is no line {}.", beyond.join(" or "));
        }
        let (png, report) = match koharu.koharu_letter(json!({ "scan": scan, "language": language, "lines": lines }), &token()).await {
            Err(e) if e.downcast_ref::<crate::host::HostError>().is_some_and(|h| h.code == "not_found") => {
                bail!("The host no longer holds the reading of {path}. Read it again, then translate the new line numbers.")
            }
            r => r?,
        };
        let stem = path.rsplit_once('.').map(|(a, _)| a).unwrap_or(path);
        let out = self.store.write_new_file(&format!("{stem}.translated.png"), &png)?;
        let said = |key: &str| -> Vec<String> {
            report
                .as_array()
                .into_iter()
                .flatten()
                .filter(|l| l[key] == true && (key == "overflows" || l["overflows"] != true))
                .map(|l| format!("{} ({} px)", l["line"], l["size"]))
                .collect()
        };
        let (over, small) = (said("overflows"), said("small"));
        let mut text = format!("Lettered {} line{}. Saved {out}.", lines.len(), if lines.len() == 1 { "" } else { "s" });
        if !over.is_empty() {
            text.push_str(&format!(
                " Lines {} run past their balloon or box: translate each again alone, shorter, with a smaller size, or with fit shrink.",
                over.join(", ")
            ));
        }
        if !small.is_empty() {
            text.push_str(&format!(
                " Lines {} shrank under half their size to fit: check they read, and translate each again shorter if not.",
                small.join(", ")
            ));
        }
        Ok(Output { text, images: vec![out] })
    }
}

fn token() -> String {
    let mut b = [0u8; 16];
    rand::fill(&mut b);
    b.iter().map(|x| format!("{x:02x}")).collect()
}

/// An image job (`create`, `edit` or `upscale`), its progress polled every
/// second beside it and sent as events.
pub async fn image_job(host: &Host, action: &str, body: Value, events: &(impl Fn(Event) + Send + Sync)) -> Result<Vec<Vec<u8>>> {
    let mut b = [0u8; 16];
    rand::fill(&mut b);
    let token: String = b.iter().map(|x| format!("{x:02x}")).collect();
    let poll = async {
        loop {
            tokio::time::sleep(Duration::from_secs(1)).await;
            if let Some((_, p)) = host.job(&token).await {
                events(Event::Progress(p));
            }
        }
    };
    let job = async {
        match action {
            "upscale" => host.upscale(body, &token).await,
            a => host.image(a == "edit", body, &token).await,
        }
    };
    // Side by side, so a slow poll never holds up the job and both stop together.
    let r = tokio::select! {
        r = job => r,
        () = poll => unreachable!("polls until the job ends"),
    };
    events(Event::Progress(None));
    r
}

fn tool(name: &str, description: &str, props: Value, required: &[&str]) -> Value {
    json!({ "type": "function", "function": {
        "name": name, "description": description,
        "parameters": { "type": "object", "properties": props, "required": required, "additionalProperties": false } } })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::Vault;

    #[test]
    fn stamps_are_utc_dates() {
        assert_eq!(stamp(0), "19700101-000000");
        assert_eq!(stamp(1_797_373_777), "20261215-222937");
    }

    fn tools() -> (tempfile::TempDir, Tools) {
        let dir = tempfile::tempdir().unwrap();
        let vault = Vault::create(Vault::folder(dir.path()).unwrap(), "correct horse battery").unwrap();
        let store = Arc::new(Store::open(vault).unwrap());
        let t = Tools {
            store,
            hosts: HashMap::new(),
            approval: RunApproval::Ask,
            can_run: false,
            fast_images: None,
            image_upscale: None,
            quality_images: None,
            image_edits: None,
            image_translation: None,
            vision: None,
            vision_how: Default::default(),
            sees: false,
            result_max: RESULT_MAX,
        };
        (dir, t)
    }

    #[tokio::test]
    async fn file_tools_work_on_the_store() {
        let (_d, t) = tools();
        let ev = |_e: Event| {};
        t.call("write", r#"{"path":"a/b.txt","content":"one\ntwo\ntwo\n"}"#, &ev).await.unwrap();
        assert_eq!(t.call("read", r#"{"path":"a/b.txt","from":2,"to":2}"#, &ev).await.unwrap().text, "two\n");
        assert!(t.call("edit", r#"{"path":"a/b.txt","old":"two","new":"2"}"#, &ev).await.is_err());
        t.call("edit", r#"{"path":"a/b.txt","old":"one","new":"1"}"#, &ev).await.unwrap();
        assert_eq!(t.call("search", r#"{"pattern":"^1$"}"#, &ev).await.unwrap().text, "a/b.txt:1: 1");
        assert_eq!(t.call("list", r#"{}"#, &ev).await.unwrap().text, "a/b.txt\t10");
        assert!(t.call("read", r#"{"path":"../x"}"#, &ev).await.is_err());
        // A line longer than one answer is given up to the cap, not refused for ever.
        t.store.write_file("min.js", format!("{}\nend\n", "é".repeat(RESULT_MAX)).as_bytes()).unwrap();
        let long = t.call("read", r#"{"path":"min.js"}"#, &ev).await.unwrap().text;
        assert!(long.starts_with("éé") && long.ends_with("[line 1 cut at 50 KiB]\n[read on from line 2]"));
        assert_eq!(t.call("read", r#"{"path":"min.js","from":2}"#, &ev).await.unwrap().text, "end\n");
        t.store.delete("min.js").unwrap();
        // A small context gets smaller answers.
        t.store.write_file("log", "a line\n".repeat(2000).as_bytes()).unwrap();
        let small = Tools { result_max: result_max(Some(8192)), ..t.clone() };
        for (tool, args) in [("read", r#"{"path":"log"}"#), ("search", r#"{"pattern":"line","path":"log"}"#)] {
            let text = small.call(tool, args, &ev).await.unwrap().text;
            assert!(text.len() < 8300, "{tool}: {}", text.len());
        }
        t.store.delete("log").unwrap();
        assert!(t.call("run", r#"{"command":"true"}"#, &ev).await.is_err(), "no run without the sandbox");
        let names: Vec<String> =
            t.schema().as_array().unwrap().iter().map(|v| v["function"]["name"].as_str().unwrap().to_string()).collect();
        assert_eq!(names, ["list", "read", "search", "write", "edit"]);
        // A file's path is refused in words the model can act on, before the command is asked about.
        let can = Tools { can_run: true, ..t };
        let err = can.call("run", r#"{"command":"true","path":"a/b.txt"}"#, &ev).await.err().unwrap();
        assert!(err.to_string().contains("a/b.txt is a file"), "{err}");
    }

    /// `read` leaves out Windows line endings, so `edit` takes lines without
    /// them and keeps the file's own.
    #[tokio::test]
    async fn an_edit_keeps_windows_line_endings() {
        let (_d, t) = tools();
        let ev = |_e: Event| {};
        t.store.write_file("w.txt", b"one\r\ntwo\r\nthree\r\n").unwrap();
        t.call("edit", r#"{"path":"w.txt","old":"one\ntwo","new":"1\n2"}"#, &ev).await.unwrap();
        t.call("edit", r#"{"path":"w.txt","old":"three","new":"3\n4"}"#, &ev).await.unwrap();
        assert_eq!(&*t.store.read_file("w.txt").unwrap(), b"1\r\n2\r\n3\r\n4\r\n");
        // Lines that end differently in one file are found as they are.
        t.store.write_file("mixed", b"a\r\nb\nc\n").unwrap();
        t.call("edit", r#"{"path":"mixed","old":"b\nc","new":"B\nC"}"#, &ev).await.unwrap();
        assert_eq!(&*t.store.read_file("mixed").unwrap(), b"a\r\nB\nC\n");
    }

    /// `rm out && mkdir out && echo > out/a`, and the reverse: every change is kept.
    #[test]
    fn a_command_can_turn_a_file_into_a_folder_and_back() {
        let (_d, t) = tools();
        t.store.write_file("w/out", b"file").unwrap();
        t.store.write_file("w/dir/a", b"a").unwrap();
        t.store.make_folder("w/dir/empty").unwrap();
        let changed = [("dir", &b"now a file"[..]), ("out/a", b"x")]
            .map(|(p, data)| (p.to_string(), sandbox::RunFile { data: data.to_vec(), exec: p == "dir" }))
            .into();
        let res = sandbox::RunResult { changed, deleted: vec!["dir/a".into(), "out".into()], ..Default::default() };
        t.store.apply_run("w", &res.deleted, &res.changed).unwrap();
        let paths: Vec<_> = t.store.list("").into_iter().map(|(p, _)| p).collect();
        assert_eq!(paths, ["w/dir", "w/out/a"]);
        assert_eq!(&*t.store.read_file("w/dir").unwrap(), b"now a file");
        // An edit leaves a program runnable.
        t.store.write_file("w/dir", b"edited").unwrap();
        assert_eq!(["w/dir", "w/out/a"].map(|p| t.store.state().files[p].exec), [true, false]);
    }
}
