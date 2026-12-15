//! The coding tools a chat model may call (the brief's "Coding tools"):
//! list, read, search, write, edit, run, image. Every path is a store path;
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
pub const READ_MAX: usize = 256 * 1024;
pub const SEARCH_MAX: usize = 200;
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
}

pub fn mime(path: &str) -> &'static str {
    match path.rsplit_once('.').map(|(_, e)| e.to_ascii_lowercase()).as_deref() {
        Some("png") => "image/png",
        Some("jpg" | "jpeg") => "image/jpeg",
        Some("webp") => "image/webp",
        Some("gif") => "image/gif",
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
                "A text file, or lines of it.",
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
        if self.can_run {
            list.push(tool("run", "Runs a shell command on a copy of a workspace folder, with no network, for at most 2 minutes. Files it makes or changes are saved back.", json!({
                "command": { "type": "string" },
                "path": { "type": "string", "description": "Folder copied in as the working folder; empty for all." } }), &["command"]));
        }
        if self.fast_images.is_some() || self.quality_images.is_some() || self.image_edits.is_some() {
            list.push(tool(
                "image",
                "Makes a picture from a prompt, or edits a workspace picture.",
                json!({
                "prompt": { "type": "string" },
                "source": { "type": "string", "description": "Picture to edit; leave out to make a new one." },
                "quality": { "type": "boolean", "description": "Slower, better model." },
                "width": { "type": "integer" }, "height": { "type": "integer" } }),
                &["prompt"],
            ));
        }
        Value::Array(list)
    }

    pub async fn call(&self, name: &str, args: &str, events: &(impl Fn(Event) + Send + Sync), _job: &str) -> Result<Output> {
        let args: Value = if args.trim().is_empty() {
            json!({})
        } else {
            serde_json::from_str(args).map_err(|_| anyhow!("The arguments aren't JSON."))?
        };
        match name {
            "list" => self.list(&args).map(Output::from),
            "read" => self.read(&args).map(Output::from),
            "search" => self.search(&args).map(Output::from),
            "write" => {
                let path = s(&args, "path")?;
                let content = s(&args, "content")?;
                self.store.write_file(path, content.as_bytes())?;
                Ok(format!("Wrote {path} ({} bytes).", content.len()).into())
            }
            "edit" => self.edit(&args).map(Output::from),
            "run" if self.can_run => self.run(&args, events).await.map(Output::from),
            "image" => self.image(&args, events).await,
            _ => bail!("No tool named {name}."),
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

    fn read(&self, args: &Value) -> Result<String> {
        let path = s(args, "path")?;
        let bytes = self.store.read_file(path)?;
        let text = std::str::from_utf8(&bytes).map_err(|_| anyhow!("{path} isn't text."))?;
        let from = args["from"].as_u64().unwrap_or(1).max(1) as usize;
        let to = args["to"].as_u64().map(|t| t as usize).unwrap_or(usize::MAX);
        let mut out = String::new();
        for (i, line) in text.lines().enumerate().skip(from - 1) {
            if i + 1 > to {
                break;
            }
            if out.len() + line.len() > READ_MAX {
                out.push_str(&format!("[cut at {} KiB; read from line {}]", READ_MAX / 1024, i + 1));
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
        if self.approval == RunApproval::Ask {
            let (tx, rx) = oneshot::channel();
            events(Event::Ask { command: command.clone(), answer: tx });
            if !rx.await.unwrap_or(false) {
                bail!("The operator declined this command.");
            }
        }
        let mut files = BTreeMap::new();
        let mut total = 0;
        for (path, size) in self.store.list(&folder) {
            total += size;
            if total > RUN_FILES_MAX {
                bail!("The folder is over {} MiB; run in a smaller one.", RUN_FILES_MAX >> 20);
            }
            let rel = if folder.is_empty() { path.clone() } else { path[folder.len() + 1..].to_string() };
            files.insert(rel, self.store.read_file(&path)?.to_vec());
        }
        let res = tokio::task::spawn_blocking(move || sandbox::run(&files, &command, &RunLimits::default())).await??;
        let join = |rel: &str| {
            if folder.is_empty() { rel.to_string() } else { format!("{folder}/{rel}") }
        };
        for (rel, bytes) in &res.changed {
            self.store.write_file(&join(rel), bytes)?;
        }
        for rel in &res.deleted {
            let _ = self.store.delete(&join(rel));
        }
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
        let prompt = s(args, "prompt")?;
        let source = args["source"].as_str();
        let target = if source.is_some() {
            self.image_edits.as_ref()
        } else if args["quality"].as_bool() == Some(true) {
            self.quality_images.as_ref().or(self.fast_images.as_ref())
        } else {
            self.fast_images.as_ref().or(self.quality_images.as_ref())
        };
        let target = target.ok_or_else(|| anyhow!("No image model is set for this in Settings."))?;
        let host = self.hosts.get(&target.host).ok_or_else(|| anyhow!("The image model's host isn't paired."))?;
        let mut body = json!({ "recipe": target.model, "prompt": prompt });
        if let Some(src) = source {
            let bytes = self.store.read_file(src)?;
            body["image"] = json!(base64::engine::general_purpose::STANDARD.encode(&*bytes));
        } else {
            for k in ["width", "height"] {
                if let Some(v) = args[k].as_u64() {
                    body[k] = json!(v.clamp(256, 2048) / 16 * 16);
                }
            }
        }
        let pngs = image_job(host, source.is_some(), body, events).await?;
        let stem = format!("images/{}", stamp(crate::state::now()));
        let mut saved = Vec::new();
        for png in pngs {
            let path = self.store.free_path(&stem, "png");
            self.store.write_file(&path, &png)?;
            saved.push(path);
        }
        Ok(Output { text: format!("Saved {}.", saved.join(", ")), images: saved })
    }
}

/// An image job, its progress polled every second beside it.
pub async fn image_job(host: &Host, edit: bool, body: Value, events: &(impl Fn(Event) + Send + Sync)) -> Result<Vec<Vec<u8>>> {
    let mut b = [0u8; 16];
    rand::fill(&mut b);
    let token: String = b.iter().map(|x| format!("{x:02x}")).collect();
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
    let (poll_host, poll_token) = (host.clone(), token.clone());
    // Polled on its own task, so a slow poll never holds up the job.
    let poller = tokio::spawn(async move {
        loop {
            tokio::time::sleep(Duration::from_secs(1)).await;
            if let Some((_, p)) = poll_host.job(&poll_token).await
                && tx.send(p).is_err()
            {
                return;
            }
        }
    });
    let job = host.image(edit, body, &token);
    tokio::pin!(job);
    let r = loop {
        tokio::select! {
            r = &mut job => break r,
            Some(p) = rx.recv() => events(Event::Progress(p)),
        }
    };
    poller.abort();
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
            quality_images: None,
            image_edits: None,
        };
        (dir, t)
    }

    #[tokio::test]
    async fn file_tools_work_on_the_store() {
        let (_d, t) = tools();
        let ev = |_e: Event| {};
        t.call("write", r#"{"path":"a/b.txt","content":"one\ntwo\ntwo\n"}"#, &ev, "").await.unwrap();
        assert_eq!(t.call("read", r#"{"path":"a/b.txt","from":2,"to":2}"#, &ev, "").await.unwrap().text, "two\n");
        assert!(t.call("edit", r#"{"path":"a/b.txt","old":"two","new":"2"}"#, &ev, "").await.is_err());
        t.call("edit", r#"{"path":"a/b.txt","old":"one","new":"1"}"#, &ev, "").await.unwrap();
        assert_eq!(t.call("search", r#"{"pattern":"^1$"}"#, &ev, "").await.unwrap().text, "a/b.txt:1: 1");
        assert_eq!(t.call("list", r#"{}"#, &ev, "").await.unwrap().text, "a/b.txt\t10");
        assert!(t.call("read", r#"{"path":"../x"}"#, &ev, "").await.is_err());
        assert!(t.call("run", r#"{"command":"true"}"#, &ev, "").await.is_err(), "no run without the sandbox");
        let names: Vec<String> =
            t.schema().as_array().unwrap().iter().map(|v| v["function"]["name"].as_str().unwrap().to_string()).collect();
        assert_eq!(names, ["list", "read", "search", "write", "edit"]);
    }
}
