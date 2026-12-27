//! Calls to a paired model host (host/API.md), over the pinned connection
//! of `tls.rs`. Only the routes in the brief's "Host routes it uses".
//! Nothing here logs a prompt, an answer or a picture.

use std::sync::{Arc, Mutex};
use std::time::Duration;

use anyhow::{Result, anyhow, bail};
use futures::StreamExt;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::pairing;
use crate::tls::{self, IDENTITY_CHANGED, Identity, Trust};

pub const HOST_PORT: u16 = 7236;

/// A host's refusal, in its own words (host/API.md, "Errors").
#[derive(Debug, Clone)]
pub struct HostError {
    pub status: u16,
    pub code: String,
    pub message: String,
}

impl std::fmt::Display for HostError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        if self.message.is_empty() { write!(f, "{} ({})", self.code, self.status) } else { f.write_str(&self.message) }
    }
}

impl std::error::Error for HostError {}

/// A paired host as the store keeps it.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub struct Pin {
    pub name: String,
    pub fingerprint: String,
    /// Where to look, tried in order, all checked against one pin.
    pub addresses: Vec<String>,
}

fn base(address: &str) -> String {
    let a = address.trim().trim_end_matches('/');
    let a = a.strip_prefix("https://").unwrap_or(a);
    // A bare IPv6 address needs brackets before a port.
    let has_port = if a.starts_with('[') { a.contains("]:") } else { a.matches(':').count() == 1 };
    if has_port {
        format!("https://{a}")
    } else if a.contains(':') && !a.starts_with('[') {
        format!("https://[{a}]:{HOST_PORT}")
    } else {
        format!("https://{a}:{HOST_PORT}")
    }
}

fn client(id: &Identity, trust: Trust, timeout: Option<Duration>) -> Result<reqwest::Client> {
    let mut b = reqwest::Client::builder()
        .use_preconfigured_tls(tls::client_config(id, trust)?)
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(Duration::from_secs(10))
        .pool_idle_timeout(Duration::from_secs(30));
    if let Some(t) = timeout {
        b = b.timeout(t);
    }
    Ok(b.build()?)
}

/// Turns a transport error into a short sentence, keeping the pin
/// mismatch's own words; never includes a body.
fn transport(e: reqwest::Error) -> anyhow::Error {
    let mut src: Option<&dyn std::error::Error> = Some(&e);
    while let Some(s) = src {
        if s.to_string().contains(IDENTITY_CHANGED) {
            return anyhow!(IDENTITY_CHANGED);
        }
        src = s.source();
    }
    if e.is_timeout() {
        anyhow!("The host didn't answer in time.")
    } else if e.is_connect() {
        anyhow!("The host can't be reached.")
    } else {
        anyhow!("The connection to the host failed.")
    }
}

async fn host_error(r: reqwest::Response) -> anyhow::Error {
    let status = r.status().as_u16();
    let v: Value = r.json().await.unwrap_or(Value::Null);
    let e = &v["error"];
    HostError { status, code: e["code"].as_str().unwrap_or("error").to_string(), message: e["message"].as_str().unwrap_or("").to_string() }
        .into()
}

/// The machine's name, for the name the host's dashboard shows.
pub fn machine_name() -> String {
    rustix::system::uname().nodename().to_string_lossy().into_owned()
}

/// Splits typed addresses: one per line, or apart by spaces or commas.
pub fn addresses(typed: &str) -> Vec<String> {
    let mut v: Vec<String> = Vec::new();
    for a in typed.split(|c: char| c.is_whitespace() || c == ',').filter(|a| !a.is_empty()) {
        if !v.iter().any(|b| b == a) {
            v.push(a.to_string());
        }
    }
    v
}

/// Pairs with the host at the first of `addresses` that answers
/// (host/PAIRING.md, "The exchange"); the pin keeps them all.
pub async fn pair(id: &Identity, addresses: &[String], typed_code: &str, name: &str) -> Result<Pin> {
    let code = pairing::normalise_code(typed_code).ok_or_else(|| anyhow!("Not a pairing code."))?;
    if addresses.is_empty() {
        bail!("The host has no address.");
    }
    let seen = Arc::new(Mutex::new(None));
    let http = client(id, Trust::Pairing(seen.clone()), Some(Duration::from_secs(30)))?;
    // The handshake alone gives the host's fingerprint; the answer
    // (401 unpaired) is not read. Only a failed connection moves on.
    let mut url = None;
    let mut last = anyhow!("The host can't be reached.");
    for a in addresses {
        let u = base(a);
        match http.get(format!("{u}/host/v1/status")).send().await {
            Ok(_) => {
                url = Some(u);
                break;
            }
            Err(e) if e.is_connect() || e.is_timeout() => last = transport(e),
            Err(e) => return Err(transport(e)),
        }
    }
    let Some(url) = url else { return Err(last) };
    let host_fp = seen.lock().unwrap_or_else(|p| p.into_inner()).clone().ok_or_else(|| anyhow!("No host certificate."))?;
    let client_fp = id.fingerprint()?;
    let nonce = pairing::new_nonce();
    let body = json!({
        "name": name.chars().take(80).collect::<String>(),
        "clientNonce": nonce,
        "proof": pairing::client_proof(&code, &host_fp, &client_fp, &nonce),
    });
    let r = http.post(format!("{url}/pair/v1")).json(&body).send().await.map_err(transport)?;
    // A second connection must have met the same key.
    if seen.lock().unwrap_or_else(|p| p.into_inner()).as_deref() != Some(host_fp.as_str()) {
        bail!("Pairing failed.");
    }
    if !r.status().is_success() {
        return Err(host_error(r).await);
    }
    let v: Value = r.json().await.map_err(|_| anyhow!("Pairing failed."))?;
    let proof = v["proof"].as_str().unwrap_or("");
    if !pairing::host_proof_ok(&code, &host_fp, &client_fp, &nonce, proof) {
        bail!("Pairing failed.");
    }
    let host_name = v["host"]["name"].as_str().unwrap_or(&addresses[0]).chars().take(80).collect();
    Ok(Pin { name: host_name, fingerprint: host_fp, addresses: addresses.to_vec() })
}

/// A connection to one paired host.
#[derive(Clone)]
pub struct Host {
    pub pin: Pin,
    http: reqwest::Client,
    /// The address that answered last, tried first.
    current: Arc<Mutex<usize>>,
}

/// One streamed piece of a chat answer.
#[derive(Debug, Clone, PartialEq)]
pub enum Delta {
    Text(String),
    Thinking(String),
    /// A tool call's piece: its index, and any of id, name, arguments.
    Tool {
        index: usize,
        id: Option<String>,
        name: Option<String>,
        arguments: String,
    },
    Usage {
        prompt: u64,
        completion: u64,
    },
    /// llama.cpp's counts while it reads and writes (`return_progress`,
    /// `timings_per_token`): numbers only, never text.
    Stats(Stats),
    Finish(String),
}

/// What a server says of a request as it runs; each field only where it says.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Stats {
    /// The whole prompt in tokens.
    pub prompt: Option<u64>,
    /// The prompt's tokens taken from the server's cache.
    pub cached: Option<u64>,
    /// Of the prompt's new tokens, how many are read so far.
    pub read: Option<u64>,
    /// Prompt tokens read per second.
    pub read_rate: Option<f64>,
    /// Tokens written so far.
    pub output: Option<u64>,
    /// Tokens written per second.
    pub output_rate: Option<f64>,
}

impl Host {
    pub fn new(id: &Identity, pin: Pin) -> Result<Self> {
        let http = client(id, Trust::Pinned(pin.fingerprint.clone()), None)?;
        Ok(Self { pin, http, current: Arc::new(Mutex::new(0)) })
    }

    /// Sends a request to the first address that connects. Only a
    /// connection failure moves on; a pin mismatch stops at once.
    async fn send(&self, make: impl Fn(&reqwest::Client, &str) -> reqwest::RequestBuilder) -> Result<reqwest::Response> {
        let n = self.pin.addresses.len();
        if n == 0 {
            bail!("The host has no address.");
        }
        let start = *self.current.lock().unwrap_or_else(|p| p.into_inner());
        let mut last = anyhow!("The host can't be reached.");
        for k in 0..n {
            let i = (start + k) % n;
            match make(&self.http, &base(&self.pin.addresses[i])).send().await {
                Ok(r) => {
                    *self.current.lock().unwrap_or_else(|p| p.into_inner()) = i;
                    return Ok(r);
                }
                Err(e) if e.is_connect() && !format!("{:?}", e).contains(IDENTITY_CHANGED) => last = transport(e),
                Err(e) => return Err(transport(e)),
            }
        }
        Err(last)
    }

    async fn json(&self, make: impl Fn(&reqwest::Client, &str) -> reqwest::RequestBuilder) -> Result<Value> {
        let r = self.send(make).await?;
        if !r.status().is_success() {
            return Err(host_error(r).await);
        }
        r.json().await.map_err(|_| anyhow!("The host's answer was unreadable."))
    }

    pub async fn status(&self) -> Result<Value> {
        self.json(|c, u| c.get(format!("{u}/host/v1/status")).timeout(Duration::from_secs(15))).await
    }

    pub async fn models(&self) -> Result<Vec<Value>> {
        let v = self.json(|c, u| c.get(format!("{u}/host/v1/models")).timeout(Duration::from_secs(30))).await?;
        Ok(v["models"].as_array().cloned().unwrap_or_default())
    }

    pub async fn recipes(&self) -> Result<Vec<Value>> {
        let v = self.json(|c, u| c.get(format!("{u}/host/v1/recipes?state=confirmed")).timeout(Duration::from_secs(30))).await?;
        Ok(v["recipes"].as_array().cloned().unwrap_or_default())
    }

    /// Unpairs: `401 unpaired` counts as done.
    pub async fn unpair(&self) -> Result<()> {
        let r = self.send(|c, u| c.delete(format!("{u}/pair/v1")).timeout(Duration::from_secs(15))).await?;
        if r.status().is_success() || r.status().as_u16() == 401 { Ok(()) } else { Err(host_error(r).await) }
    }

    /// Asks the host to let go of what it holds of this client's work.
    pub async fn forget(&self) -> Result<()> {
        self.json(|c, u| c.post(format!("{u}/host/v1/forget")).json(&json!({})).timeout(Duration::from_secs(30))).await.map(|_| ())
    }

    /// Progress of a tagged job: `(state, progress)`, or `None` once it ended.
    pub async fn job(&self, token: &str) -> Option<(String, Option<f64>)> {
        let v = self.json(|c, u| c.get(format!("{u}/host/v1/jobs/{token}")).timeout(Duration::from_secs(10))).await.ok()?;
        Some((v["state"].as_str()?.to_string(), v["progress"].as_f64()))
    }

    /// Streams a chat completion. `body` is OpenAI's request without
    /// `stream`; each piece goes to `on`. Returns when the answer ends.
    pub async fn chat(&self, mut body: Value, job: &str, mut on: impl FnMut(Delta)) -> Result<()> {
        body["stream"] = json!(true);
        body["stream_options"] = json!({ "include_usage": true });
        let r = self.send(|c, u| c.post(format!("{u}/v1/chat/completions")).header("X-Lyrica-Job", job).json(&body)).await?;
        if !r.status().is_success() {
            return Err(host_error(r).await);
        }
        let mut stream = r.bytes_stream();
        let mut buf: Vec<u8> = Vec::new();
        while let Some(chunk) = stream.next().await {
            buf.extend_from_slice(&chunk.map_err(transport)?);
            while let Some(end) = buf.iter().position(|&b| b == b'\n') {
                let line: Vec<u8> = buf.drain(..=end).collect();
                let line = String::from_utf8_lossy(&line);
                let Some(data) = line.trim_end().strip_prefix("data:") else {
                    continue;
                };
                let data = data.trim_start();
                if data == "[DONE]" {
                    return Ok(());
                }
                let Ok(v) = serde_json::from_str::<Value>(data) else {
                    continue;
                };
                if v.get("error").is_some() {
                    let e = &v["error"];
                    return Err(HostError {
                        status: 200,
                        code: e["code"].as_str().unwrap_or("error").into(),
                        message: e["message"].as_str().unwrap_or("").into(),
                    }
                    .into());
                }
                for d in parse_chunk(&v) {
                    on(d);
                }
            }
        }
        Ok(())
    }

    /// `POST /host/v1/images/create` or `/edit`, sent as JSON (host/API.md,
    /// "Sending files"). Returns each PNG's bytes.
    pub async fn image(&self, edit: bool, body: Value, job: &str) -> Result<Vec<Vec<u8>>> {
        let route = if edit { "edit" } else { "create" };
        let v = self.json(|c, u| c.post(format!("{u}/host/v1/images/{route}")).header("X-Lyrica-Job", job).json(&body)).await?;
        pngs(&v)
    }

    /// `POST /v1/audio/speech`: one piece of text read aloud, as raw 16-bit
    /// little-endian mono PCM at 24 kHz, streamed (host/API.md).
    pub async fn speak(&self, body: Value) -> Result<reqwest::Response> {
        let r = self.send(|c, u| c.post(format!("{u}/v1/audio/speech")).json(&body)).await?;
        if !r.status().is_success() {
            return Err(host_error(r).await);
        }
        Ok(r)
    }

    /// `POST /host/v1/images/upscale`: the upscaled PNG.
    pub async fn upscale(&self, body: Value, job: &str) -> Result<Vec<Vec<u8>>> {
        let v = self.json(|c, u| c.post(format!("{u}/host/v1/images/upscale")).header("X-Lyrica-Job", job).json(&body)).await?;
        pngs(&v)
    }

    /// `POST /host/v1/koharu/read`.
    pub async fn koharu_read(&self, body: Value, job: &str) -> Result<Value> {
        self.json(|c, u| c.post(format!("{u}/host/v1/koharu/read")).header("X-Lyrica-Job", job).json(&body)).await
    }

    /// `POST /host/v1/koharu/letter`: the lettered PNG and the
    /// `Koharu-Lettered` report.
    pub async fn koharu_letter(&self, body: Value, job: &str) -> Result<(Vec<u8>, Value)> {
        let r = self.send(|c, u| c.post(format!("{u}/host/v1/koharu/letter")).header("X-Lyrica-Job", job).json(&body)).await?;
        if !r.status().is_success() {
            return Err(host_error(r).await);
        }
        let report = r
            .headers()
            .get("koharu-lettered")
            .and_then(|h| h.to_str().ok())
            .and_then(|s| serde_json::from_str(s).ok())
            .unwrap_or(Value::Null);
        let png = r.bytes().await.map_err(transport)?.to_vec();
        Ok((png, report))
    }
}

/// Each PNG of an image answer (`images[].png`, base64).
fn pngs(v: &Value) -> Result<Vec<Vec<u8>>> {
    use base64::Engine;
    v["images"]
        .as_array()
        .ok_or_else(|| anyhow!("The host sent no image."))?
        .iter()
        .map(|i| {
            base64::engine::general_purpose::STANDARD
                .decode(i["png"].as_str().unwrap_or(""))
                .map_err(|_| anyhow!("The host's image was unreadable."))
        })
        .collect()
}

/// The pieces of one streamed chunk, in order.
pub fn parse_chunk(v: &Value) -> Vec<Delta> {
    let mut out = Vec::new();
    if let Some(choice) = v["choices"].get(0) {
        let d = &choice["delta"];
        // llama.cpp and vLLM name the thinking differently.
        for key in ["reasoning_content", "reasoning"] {
            if let Some(t) = d[key].as_str().filter(|t| !t.is_empty()) {
                out.push(Delta::Thinking(t.to_string()));
                break;
            }
        }
        if let Some(t) = d["content"].as_str().filter(|t| !t.is_empty()) {
            out.push(Delta::Text(t.to_string()));
        }
        for (k, call) in d["tool_calls"].as_array().into_iter().flatten().enumerate() {
            out.push(Delta::Tool {
                index: call["index"].as_u64().map(|i| i as usize).unwrap_or(k),
                id: call["id"].as_str().map(str::to_string),
                name: call["function"]["name"].as_str().map(str::to_string),
                arguments: call["function"]["arguments"].as_str().unwrap_or("").to_string(),
            });
        }
        if let Some(f) = choice["finish_reason"].as_str() {
            out.push(Delta::Finish(f.to_string()));
        }
    }
    let mut stats = Stats::default();
    let p = &v["prompt_progress"];
    // llama.cpp: `processed` counts the cached tokens too, and `time_ms` runs from the read's start.
    if let (Some(total), Some(processed)) = (p["total"].as_u64(), p["processed"].as_u64()) {
        let cache = p["cache"].as_u64().unwrap_or(0);
        let read = processed.saturating_sub(cache);
        stats.prompt = Some(total);
        stats.cached = Some(cache);
        stats.read = Some(read);
        stats.read_rate = p["time_ms"].as_f64().filter(|ms| *ms > 0.0 && read > 0).map(|ms| read as f64 * 1000.0 / ms);
    }
    let t = &v["timings"];
    if let Some(n) = t["predicted_n"].as_u64().filter(|n| *n > 0) {
        stats.output = Some(n);
        stats.output_rate = t["predicted_per_second"].as_f64().filter(|r| *r > 0.0);
    }
    if t.is_object() {
        stats.read_rate = stats.read_rate.or(t["prompt_per_second"].as_f64().filter(|r| *r > 0.0));
        stats.cached = stats.cached.or(t["cache_n"].as_u64());
        stats.read = stats.read.or(t["prompt_n"].as_u64());
    }
    if stats != Stats::default() {
        out.push(Delta::Stats(stats));
    }
    if let Some(u) = v.get("usage").filter(|u| u.is_object()) {
        out.push(Delta::Usage {
            prompt: u["prompt_tokens"].as_u64().unwrap_or(0),
            completion: u["completion_tokens"].as_u64().unwrap_or(0),
        });
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn addresses_get_the_host_port() {
        assert_eq!(base("10.0.0.2"), "https://10.0.0.2:7236");
        assert_eq!(base("box.tail.ts.net:7000/"), "https://box.tail.ts.net:7000");
        assert_eq!(base("https://box"), "https://box:7236");
        assert_eq!(base("fd00::2"), "https://[fd00::2]:7236");
        assert_eq!(base("[fd00::2]:9"), "https://[fd00::2]:9");
    }

    #[test]
    fn chunks_split_into_pieces() {
        let v: Value = serde_json::from_str(
            r#"{"choices":[{"delta":{"reasoning_content":"hm","content":"Hi","tool_calls":[{"index":0,"id":"c1","function":{"name":"read","arguments":"{\"pa"}}]},"finish_reason":null}]}"#,
        )
        .unwrap();
        assert_eq!(
            parse_chunk(&v),
            vec![
                Delta::Thinking("hm".into()),
                Delta::Text("Hi".into()),
                Delta::Tool { index: 0, id: Some("c1".into()), name: Some("read".into()), arguments: "{\"pa".into() },
            ]
        );
        let v: Value = serde_json::from_str(r#"{"choices":[],"usage":{"prompt_tokens":5,"completion_tokens":2}}"#).unwrap();
        assert_eq!(parse_chunk(&v), vec![Delta::Usage { prompt: 5, completion: 2 }]);
    }

    /// A fake host: TLS 1.3 with any client certificate, answering pairing
    /// as host/PAIRING.md says and `GET /host/v1/status` only for `pinned`.
    mod fake {
        use std::sync::{Arc, Mutex};

        use rustls::pki_types::{CertificateDer, PrivateKeyDer, PrivatePkcs8KeyDer, UnixTime};
        use rustls::server::danger::{ClientCertVerified, ClientCertVerifier};
        use rustls::{DigitallySignedStruct, DistinguishedName, SignatureScheme};
        use tokio::io::{AsyncReadExt, AsyncWriteExt};

        use crate::tls::{Identity, spki_fingerprint};

        #[derive(Debug)]
        struct AnyClient;
        impl ClientCertVerifier for AnyClient {
            fn root_hint_subjects(&self) -> &[DistinguishedName] {
                &[]
            }
            fn verify_client_cert(
                &self,
                _: &CertificateDer<'_>,
                _: &[CertificateDer<'_>],
                _: UnixTime,
            ) -> Result<ClientCertVerified, rustls::Error> {
                Ok(ClientCertVerified::assertion())
            }
            fn verify_tls12_signature(
                &self,
                _: &[u8],
                _: &CertificateDer<'_>,
                _: &DigitallySignedStruct,
            ) -> Result<rustls::client::danger::HandshakeSignatureValid, rustls::Error> {
                Err(rustls::Error::General("tls12".into()))
            }
            fn verify_tls13_signature(
                &self,
                m: &[u8],
                c: &CertificateDer<'_>,
                d: &DigitallySignedStruct,
            ) -> Result<rustls::client::danger::HandshakeSignatureValid, rustls::Error> {
                rustls::crypto::verify_tls13_signature(
                    m,
                    c,
                    d,
                    &rustls::crypto::aws_lc_rs::default_provider().signature_verification_algorithms,
                )
            }
            fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
                rustls::crypto::aws_lc_rs::default_provider().signature_verification_algorithms.supported_schemes()
            }
        }

        /// Starts the host; returns its port and the pinned client prints.
        pub async fn start(id: &Identity, code: &'static str) -> (u16, Arc<Mutex<Vec<String>>>) {
            let key = PrivateKeyDer::Pkcs8(PrivatePkcs8KeyDer::from(id.key.to_vec()));
            let config = rustls::ServerConfig::builder_with_provider(Arc::new(rustls::crypto::aws_lc_rs::default_provider()))
                .with_protocol_versions(&[&rustls::version::TLS13])
                .unwrap()
                .with_client_cert_verifier(Arc::new(AnyClient))
                .with_single_cert(vec![CertificateDer::from(id.cert.clone())], key)
                .unwrap();
            let acceptor = tokio_rustls::TlsAcceptor::from(Arc::new(config));
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let port = listener.local_addr().unwrap().port();
            let host_fp = id.fingerprint().unwrap();
            let pinned = Arc::new(Mutex::new(Vec::new()));
            let pins = pinned.clone();
            let jobs = Arc::new(Mutex::new(std::collections::HashSet::new()));
            tokio::spawn(async move {
                loop {
                    let Ok((tcp, _)) = listener.accept().await else {
                        return;
                    };
                    let (acceptor, pins, host_fp, jobs) = (acceptor.clone(), pins.clone(), host_fp.clone(), jobs.clone());
                    // Each connection on its own task, as a real host serves them.
                    tokio::spawn(async move {
                        let Ok(mut tls) = acceptor.accept(tcp).await else {
                            return;
                        };
                        let client_fp = spki_fingerprint(&tls.get_ref().1.peer_certificates().unwrap()[0]).unwrap();
                        let mut buf = Vec::new();
                        let mut chunk = [0u8; 4096];
                        let (head, body) = loop {
                            let n = tls.read(&mut chunk).await.unwrap_or(0);
                            if n == 0 {
                                break (String::new(), Vec::new());
                            }
                            buf.extend_from_slice(&chunk[..n]);
                            if let Some(at) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                                let head = String::from_utf8_lossy(&buf[..at]).to_string();
                                let len: usize = head
                                    .lines()
                                    .find_map(|l| l.to_ascii_lowercase().strip_prefix("content-length:").map(|v| v.trim().parse().unwrap()))
                                    .unwrap_or(0);
                                while buf.len() < at + 4 + len {
                                    let n = tls.read(&mut chunk).await.unwrap();
                                    buf.extend_from_slice(&chunk[..n]);
                                }
                                break (head, buf[at + 4..at + 4 + len].to_vec());
                            }
                        };
                        let (status, answer) = if head.starts_with("POST /pair/v1") {
                            let v: serde_json::Value = serde_json::from_slice(&body).unwrap();
                            let nonce = v["clientNonce"].as_str().unwrap();
                            let want = crate::pairing::client_proof(code, &host_fp, &client_fp, nonce);
                            if v["proof"].as_str() == Some(want.as_str()) {
                                pins.lock().unwrap().push(client_fp.clone());
                                let proof = crate::pairing::host_proof_for_tests(code, &host_fp, &client_fp, nonce);
                                (200, serde_json::json!({ "host": { "name": "fake-host", "fingerprint": host_fp }, "proof": proof }))
                            } else {
                                (403, serde_json::json!({ "error": { "code": "pairing_failed" } }))
                            }
                        } else if pins.lock().unwrap().contains(&client_fp) {
                            // A job's token is new for each request, as on the real host.
                            let job = head.lines().find_map(|l| l.to_ascii_lowercase().strip_prefix("x-lyrica-job:").map(String::from));
                            let (status, kind, bytes) = if job.is_some_and(|j| !jobs.lock().unwrap().insert(j)) {
                                let e = serde_json::json!({ "error": { "code": "invalid", "message": "That X-Lyrica-Job is already in use." } });
                                (400, "application/json", e.to_string().into_bytes())
                            } else {
                                routes(&head, &body)
                            };
                            // An answer that breaks off, or one still being written.
                            let has = |t: &str| body.windows(t.len()).any(|w| w == t.as_bytes());
                            let (cut, slow) = (has("break off"), has("take long"));
                            let reply = format!(
                                "HTTP/1.1 {status} X\r\ncontent-type: {kind}\r\ncontent-length: {}\r\nconnection: close\r\n\r\n",
                                bytes.len() + usize::from(cut || slow)
                            );
                            let _ = tls.write_all(reply.as_bytes()).await;
                            let _ = tls.write_all(&bytes).await;
                            if slow {
                                let _ = tls.flush().await;
                                std::future::pending::<()>().await;
                            }
                            let _ = tls.shutdown().await;
                            return;
                        } else {
                            (401, serde_json::json!({ "error": { "code": "unpaired", "message": "Not paired." } }))
                        };
                        let body = answer.to_string();
                        let reply = format!(
                            "HTTP/1.1 {status} X\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
                            body.len()
                        );
                        let _ = tls.write_all(reply.as_bytes()).await;
                        let _ = tls.shutdown().await;
                    });
                }
            });
            (port, pinned)
        }

        fn sse(chunks: &[serde_json::Value]) -> Vec<u8> {
            let mut out = String::new();
            for c in chunks {
                out.push_str(&format!("data: {c}\n\n"));
            }
            out.push_str("data: [DONE]\n\n");
            out.into_bytes()
        }

        /// What a paired client gets: a chat model, Headless Koharu, one
        /// recipe, a streamed answer (a `list` call when tools are offered
        /// and the last message is the user's), and a small picture.
        pub fn routes(head: &str, body: &[u8]) -> (u16, &'static str, Vec<u8>) {
            use serde_json::json;
            let line = head.lines().next().unwrap_or("");
            let json = |v: serde_json::Value| (200, "application/json", v.to_string().into_bytes());
            if line.starts_with("GET /host/v1/status") {
                json(json!({ "name": "fake-host", "state": "running" }))
            } else if line.starts_with("GET /host/v1/models") {
                json(json!({ "models": [
                    { "id": "lyrica/huggingface/Qwen/Qwen4-35B-A3B-GGUF/Qwen4-35B-A3B-Q4_K_M.gguf", "kind": "chat", "server": "llamacpp",
                      "contextLength": 32768,
                      "capabilities": { "tools": true, "vision": true, "reasoning": ["off", "low", "medium", "high"],
                        "efforts": { "low": "low", "medium": "high", "high": "xhigh" } } },
                    { "id": "lyrica/huggingface/Qwen/Qwen3-8B-GGUF/Qwen3-8B-Q4_K_M.gguf", "kind": "chat",
                      "capabilities": { "tools": true, "vision": false, "reasoning": ["off", "on"] } },
                    { "id": "Maya-L/GLM-5.3-Flash-Maya-L-00001-of-00004.gguf", "displayName": "GLM 5.3 Flash Maya-L",
                      "kind": "chat", "server": "llamacpp", "engine": "maya", "contextLength": 262144,
                      "capabilities": { "tools": true, "vision": true, "ablate": true } },
                    { "id": "lyrica/huggingface/Qwen/Qwen3-Embedding-0.6B-GGUF/Qwen3-Embedding-0.6B-Q8_0.gguf", "kind": "embedding", "capabilities": {} },
                    { "id": "koharu", "kind": "translate", "capabilities": {} },
                    { "id": "lyrica/huggingface/Qwen/Qwen3-8B-GGUF/Qwen3-8B-Q8_0.gguf", "kind": "chat", "server": "llamacpp",
                      "loras": [{ "file": "loras/qwen3-8b-pirate.gguf", "strength": 0.8 }],
                      "capabilities": { "tools": true, "vision": false } },
                    { "id": "kokoro-82m", "kind": "speak", "contextLength": null, "capabilities": {},
                      "speak": { "voices": [{ "id": "af_heart", "language": "en" }, { "id": "af_bella", "language": "en" }, { "id": "zf_xiaoxiao", "language": "zh" }] } } ] }))
            } else if line.starts_with("GET /host/v1/recipes") {
                json(json!({ "recipes": [
                        { "id": "r1", "name": "Z-Image Turbo", "arch": "z-image", "ready": true, "does": ["create", "edit"], "useFor": "fast" },
                        { "id": "r2", "name": "Qwen Image 2.1", "arch": "qwen-image", "ready": true, "does": ["create"], "useFor": "quality" },
                        { "id": "r3", "name": "SeedVR2", "arch": "seedvr2", "ready": true, "does": ["upscale"] } ] }))
            } else if line.starts_with("POST /v1/chat/completions") {
                let req: serde_json::Value = serde_json::from_slice(body).unwrap_or_default();
                let last = req["messages"].as_array().and_then(|m| m.last()).cloned().unwrap_or_default();
                let chunk =
                    |delta: serde_json::Value, finish: Option<&str>| json!({ "choices": [{ "delta": delta, "finish_reason": finish }] });
                let system = req["messages"][0]["content"].as_str().unwrap_or("");
                if last["content"].as_str().is_some_and(|t| t.contains("break off") || t.contains("take long")) {
                    let part = chunk(json!({ "reasoning_content": "Hm.", "content": "The first half" }), None);
                    return (200, "text/event-stream", format!("data: {part}\n\n").into_bytes());
                }
                let chunks = if req["model"].as_str().is_some_and(|id| id.starts_with("Maya-L/")) {
                    // Show the wire value in the manual UI test, including a missing field.
                    vec![chunk(json!({ "content": format!("ablate = {}", req["ablate"]) }), Some("stop"))]
                } else if last["content"].to_string().contains("snippet") {
                    vec![
                        chunk(
                            json!({ "content": "Run it with:\n\n```sh\ncargo test --quiet\n```\n\nThe page it reads:\n\n![lighthouse](lighthouse.png)" }),
                            Some("stop"),
                        ),
                        json!({ "choices": [], "usage": { "prompt_tokens": 26100, "completion_tokens": 40 } }),
                    ]
                } else if system.starts_with("Translate") {
                    vec![chunk(
                        json!({ "content": "[{\"line\": 1, \"to\": \"Lighthouse\"}, {\"line\": 2, \"to\": \"Dusk\"}]" }),
                        Some("stop"),
                    )]
                } else if req["tools"].is_array() && last["role"] == "user" && last["content"].to_string().contains("tests") {
                    vec![chunk(
                        json!({ "tool_calls": [{ "index": 0, "id": "c2", "function": { "name": "run", "arguments": "{\"command\":\"cd parser && cargo test --quiet\"}" } }] }),
                        Some("tool_calls"),
                    )]
                } else if req["tools"].is_array() && last["role"] == "user" {
                    vec![
                        chunk(json!({ "reasoning_content": "Look at the files first." }), None),
                        chunk(
                            json!({ "tool_calls": [{ "index": 0, "id": "c1", "function": { "name": "list", "arguments": "{\"pa" } }] }),
                            None,
                        ),
                        chunk(json!({ "tool_calls": [{ "index": 0, "function": { "arguments": "th\":\"\"}" } }] }), Some("tool_calls")),
                    ]
                } else {
                    let text = if last["role"] == "tool" {
                        "The folder holds **three** files:\n\n- `notes.md`, the parser notes\n- [guide.md](guide.md)\n- `lighthouse.png`"
                    } else {
                        "Hello."
                    };
                    vec![
                        chunk(json!({ "content": text }), Some("stop")),
                        json!({ "choices": [], "usage": { "prompt_tokens": 120, "completion_tokens": 8 } }),
                    ]
                };
                (200, "text/event-stream", sse(&chunks))
            } else if line.starts_with("POST /v1/audio/speech") {
                // Two bytes of silence a character, as one 16-bit sample, in the voice asked for.
                let req: serde_json::Value = serde_json::from_slice(body).unwrap_or_default();
                if req["response_format"] != "pcm" || !req["voice"].is_string() {
                    return (
                        400,
                        "application/json",
                        json!({ "error": { "code": "invalid", "message": "voice and pcm" } }).to_string().into_bytes(),
                    );
                }
                (200, "audio/pcm;rate=24000", vec![0u8; 2 * req["input"].as_str().unwrap_or("").chars().count()])
            } else if line.starts_with("POST /host/v1/images/upscale")
                && serde_json::from_slice::<serde_json::Value>(body).is_ok_and(|r| !r["image"].is_string() || r.get("prompt").is_some())
            {
                (
                    400,
                    "application/json",
                    json!({ "error": { "code": "invalid", "message": "upscale takes an image and no prompt" } }).to_string().into_bytes(),
                )
            } else if line.starts_with("POST /host/v1/images/") {
                let req: serde_json::Value = serde_json::from_slice(body).unwrap();
                if req["recipe"] == "clear-negative" {
                    assert_eq!(req["negativePrompt"], "");
                }
                let mut png = Vec::new();
                let img = image::RgbImage::from_fn(96, 64, |x, y| image::Rgb([(x * 2) as u8, (y * 3) as u8, 160]));
                img.write_to(&mut std::io::Cursor::new(&mut png), image::ImageFormat::Png).unwrap();
                use base64::Engine;
                json(
                    json!({ "images": [{ "png": base64::engine::general_purpose::STANDARD.encode(&png), "width": 96, "height": 64, "seed": 1 }] }),
                )
            } else if line.starts_with("POST /host/v1/koharu/read") {
                json(json!({ "scan": "s1", "width": 640, "height": 400, "lines": [
                    { "line": 1, "box": [10, 10, 80, 30], "vertical": false, "kind": "text", "text": "灯台", "language": "ja" },
                    { "line": 2, "box": [10, 60, 80, 30], "vertical": false, "kind": "text", "text": "夕暮れ", "language": "ja" } ] }))
            } else if line.starts_with("POST /host/v1/koharu/letter") {
                let mut png = Vec::new();
                let img = image::RgbImage::from_fn(96, 64, |x, _| image::Rgb([200, (x * 2) as u8, 90]));
                img.write_to(&mut std::io::Cursor::new(&mut png), image::ImageFormat::Png).unwrap();
                (200, "image/png", png)
            } else if line.starts_with("POST /host/v1/forget") {
                json(json!({}))
            } else {
                (404, "application/json", json!({ "error": { "code": "not_found", "message": "No such route." } }).to_string().into_bytes())
            }
        }
    }

    /// A store with one file, a chat asking `text`, and the turn that answers it.
    async fn asked(
        text: &str,
    ) -> (tempfile::TempDir, std::sync::Arc<crate::state::Store>, String, crate::agent::Turn, crate::agent::Record, crate::tools::Tools)
    {
        use crate::agent::{Record, Turn};
        use crate::state::{RunApproval, Store};
        let host_id = Identity::generate().unwrap();
        let client_id = Identity::generate().unwrap();
        let (port, _) = fake::start(&host_id, "7KQ2M9XD4RTBW1HZ").await;
        let pin = pair(&client_id, &[format!("127.0.0.1:{port}")], "7KQ2M9XD4RTBW1HZ", "t").await.unwrap();
        let host = Host::new(&client_id, pin).unwrap();
        let dir = tempfile::tempdir().unwrap();
        let store = std::sync::Arc::new(
            Store::open(crate::store::Vault::create(crate::store::Vault::folder(dir.path()).unwrap(), "correct horse battery").unwrap())
                .unwrap(),
        );
        store.write_file("src/main.rs", b"fn main() {}").unwrap();
        let tools = crate::tools::Tools {
            store: store.clone(),
            hosts: Default::default(),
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
            result_max: crate::tools::RESULT_MAX,
        };
        let chat = crate::store::Vault::new_id();
        let first = Record::user(text, vec![]);
        store.vault.append_chat(&chat, &first).unwrap();
        let turn = Turn {
            chat: chat.clone(),
            host,
            model: "m".into(),
            system: String::new(),
            effort: None,
            ablate: None,
            tools: true,
            vision: false,
            window: None,
            llama: false,
            parallel: 1,
            opens_thinking: false,
            loras: None,
        };
        (dir, store, chat, turn, first, tools)
    }

    /// A chat turn end to end: the model calls `list`, the result goes
    /// back, and its answer ends the turn; all of it sealed in the chat.
    #[tokio::test]
    async fn a_turn_runs_a_tool_and_answers() {
        use crate::agent::{self, Event, Record};
        let (_dir, store, chat, turn, first, tools) = asked("What's in the folder?").await;
        let errors = std::sync::Mutex::new(Vec::new());
        let (_stop, never) = tokio::sync::oneshot::channel();
        agent::run(turn, store.clone(), vec![first], tools, never, |e| {
            if let Event::Error(e) = e {
                errors.lock().unwrap().push(e);
            }
        })
        .await;
        assert!(errors.lock().unwrap().is_empty(), "{:?}", errors.lock().unwrap());
        let saved: Vec<Record> = store.vault.read_chat(&chat).unwrap();
        let roles: Vec<&str> = saved.iter().map(|r| r.role()).collect();
        assert_eq!(roles, ["user", "assistant", "tool", "assistant"]);
        assert_eq!(saved[1].msg["tool_calls"][0]["function"]["arguments"], "{\"path\":\"\"}");
        assert_eq!(saved[1].thinking.as_deref(), Some("Look at the files first."));
        assert_eq!(saved[2].text(), "src/main.rs\t12");
        assert!(saved[3].text().starts_with("The folder holds **three** files:"));
    }

    /// What came of a reply is kept, marked as stopped, when its host goes
    /// away and when Stop is pressed; the chat holds it once.
    #[tokio::test]
    async fn a_reply_cut_short_is_kept() {
        use crate::agent::{self, Event, Record};
        for (text, stopped) in [("Please break off", false), ("Please take long", true)] {
            let (_dir, store, chat, turn, first, tools) = asked(text).await;
            let (press, stop) = tokio::sync::oneshot::channel();
            let (press, seen) = (Mutex::new(Some(press)), Mutex::new(Vec::new()));
            let run = agent::run(turn, store.clone(), vec![first], tools, stop, |e| match e {
                Event::Text(_) if stopped => drop(press.lock().unwrap().take().map(|p| p.send(()))),
                Event::Saved(r) => seen.lock().unwrap().push(r.text().to_string()),
                Event::Error(_) => seen.lock().unwrap().push("error".into()),
                Event::Done => seen.lock().unwrap().push("done".into()),
                _ => {}
            });
            tokio::time::timeout(Duration::from_secs(10), run).await.expect("the turn ends");
            let want: &[&str] = if stopped { &["The first half", "done"] } else { &["The first half", "error", "done"] };
            assert_eq!(*seen.lock().unwrap(), want);
            let saved: Vec<Record> = store.vault.read_chat(&chat).unwrap();
            assert_eq!(saved.len(), 2);
            assert_eq!((saved[1].text(), saved[1].thinking.as_deref(), saved[1].stopped), ("The first half", Some("Hm."), true));
        }
    }

    /// The image tool's upscale goes to the Image upscaling recipe, and its result is saved.
    #[tokio::test]
    async fn the_image_tool_upscales_with_the_upscaling_recipe() {
        use crate::state::{ModelRef, RunApproval, Store};
        let (host_id, client_id) = (Identity::generate().unwrap(), Identity::generate().unwrap());
        let (port, _) = fake::start(&host_id, "7KQ2M9XD4RTBW1HZ").await;
        let pin = pair(&client_id, &[format!("127.0.0.1:{port}")], "7KQ2M9XD4RTBW1HZ", "t").await.unwrap();
        let fp = pin.fingerprint.clone();
        let host = Host::new(&client_id, pin).unwrap();
        let dir = tempfile::tempdir().unwrap();
        let store = std::sync::Arc::new(
            Store::open(crate::store::Vault::create(crate::store::Vault::folder(dir.path()).unwrap(), "pass").unwrap()).unwrap(),
        );
        store.write_file("photo.png", b"not really a png").unwrap();
        let tools = crate::tools::Tools {
            store: store.clone(),
            hosts: [(fp.clone(), host)].into(),
            approval: RunApproval::Ask,
            can_run: false,
            fast_images: None,
            image_upscale: Some(ModelRef { host: fp, model: "r3".into() }),
            quality_images: None,
            image_edits: None,
            image_translation: None,
            vision: None,
            vision_how: Default::default(),
            sees: false,
            result_max: crate::tools::RESULT_MAX,
        };
        let schema = tools.schema();
        let image = schema.as_array().unwrap().iter().find(|t| t["function"]["name"] == "image").unwrap();
        assert_eq!(image["function"]["parameters"]["properties"]["action"]["enum"], serde_json::json!(["upscale"]));
        let out = tools.call("image", r#"{"action":"upscale","image":"photo.png","scale":9}"#, &|_| {}).await.unwrap();
        assert_eq!(out.images.len(), 1);
        assert!(store.read_file(&out.images[0]).unwrap().starts_with(b"\x89PNG"));
        let refused = tools.call("image", r#"{"action":"create","prompt":"a cat"}"#, &|_| {}).await.err().unwrap();
        assert!(refused.to_string().contains("Fast images"), "{refused}");
        let mut tools = tools;
        let mut recipe = tools.image_upscale.clone().unwrap();
        recipe.model = "clear-negative".into();
        tools.fast_images = Some(recipe);
        let made = tools.call("image", r#"{"action":"create","prompt":"a garden","negativePrompt":""}"#, &|_| {}).await.unwrap();
        assert_eq!(made.images.len(), 1);
    }

    /// Read aloud asks for each piece in its language's voice, as PCM.
    #[tokio::test]
    async fn read_aloud_asks_the_host_for_each_piece_in_its_voice() {
        let (host_id, client_id) = (Identity::generate().unwrap(), Identity::generate().unwrap());
        let (port, _) = fake::start(&host_id, "7KQ2M9XD4RTBW1HZ").await;
        let pin = pair(&client_id, &[format!("127.0.0.1:{port}")], "7KQ2M9XD4RTBW1HZ", "t").await.unwrap();
        let host = Host::new(&client_id, pin).unwrap();
        let r = host
            .speak(serde_json::json!({ "model": "kokoro-82m", "input": "Hello.", "voice": "af_heart", "response_format": "pcm" }))
            .await
            .unwrap();
        assert_eq!(r.bytes().await.unwrap().len(), 12);
        assert!(host.speak(serde_json::json!({ "model": "kokoro-82m", "input": "Hello.", "response_format": "pcm" })).await.is_err());
    }

    /// Stop and Lock abort the reading; its player must end with it, not
    /// play on detached with the answer's speech in memory.
    #[tokio::test]
    async fn stopping_a_reading_stops_its_player() {
        let (host_id, client_id) = (Identity::generate().unwrap(), Identity::generate().unwrap());
        let (port, _) = fake::start(&host_id, "7KQ2M9XD4RTBW1HZ").await;
        let pin = pair(&client_id, &[format!("127.0.0.1:{port}")], "7KQ2M9XD4RTBW1HZ", "t").await.unwrap();
        let voice = crate::speak::Voice {
            host: Host::new(&client_id, pin).unwrap(),
            model: "kokoro-82m".into(),
            voices: vec![("af_heart".into(), "en".into())],
            chosen: Default::default(),
            speed: None,
        };
        let (started, mut playing) = tokio::sync::mpsc::channel::<()>(1);
        let (gone, ended) = tokio::sync::oneshot::channel::<()>();
        let player = move |_pcm| async move {
            let _gone = gone;
            started.send(()).await.ok();
            std::future::pending::<anyhow::Result<()>>().await
        };
        let reading = tokio::spawn(crate::speak::read_with(voice, "One. Two. Three.".repeat(50), player));
        playing.recv().await.unwrap();
        reading.abort();
        let _ = reading.await;
        // The player's end drops its sender: the receiver sees Err.
        let left = tokio::time::timeout(std::time::Duration::from_secs(2), ended).await;
        assert!(matches!(left, Ok(Err(_))), "the player is still running");
    }

    /// Plays a whole reading on a live sound server and returns once it has
    /// played out: `XDG_RUNTIME_DIR` must hold `pulse/native` (a null sink will do).
    #[tokio::test]
    #[ignore]
    async fn read_aloud_plays_to_the_end_on_a_sound_server() {
        crate::read_sound_cookie();
        let (host_id, client_id) = (Identity::generate().unwrap(), Identity::generate().unwrap());
        let (port, _) = fake::start(&host_id, "7KQ2M9XD4RTBW1HZ").await;
        let pin = pair(&client_id, &[format!("127.0.0.1:{port}")], "7KQ2M9XD4RTBW1HZ", "t").await.unwrap();
        let host = Host::new(&client_id, pin).unwrap();
        let voice = crate::speak::Voice {
            host,
            model: "kokoro-82m".into(),
            voices: vec![("af_heart".into(), "en".into()), ("zf_xiaoxiao".into(), "zh".into())],
            chosen: Default::default(),
            speed: Some(1.2),
        };
        let text = "First sentence here. A second one follows.\n\n```sh\nls\n```\n\n你好。".repeat(20);
        let read = tokio::time::timeout(std::time::Duration::from_secs(20), crate::speak::read_aloud(voice, text)).await;
        assert!(matches!(read, Ok(Ok(()))), "{:?}", read.map(|r| r.map_err(|e| e.to_string())));
    }

    /// Serves the fake host for UI screenshots: `cargo test fake_host_for_screens -- --ignored --nocapture`.
    #[tokio::test]
    #[ignore]
    async fn fake_host_for_screens() {
        let (port, _) = fake::start(&Identity::generate().unwrap(), "7KQ2M9XD4RTBW1HZ").await;
        println!("fake host on 127.0.0.1:{port}, code 7KQ2-M9XD-4RTB-W1HZ");
        tokio::time::sleep(std::time::Duration::from_secs(1800)).await;
    }

    #[tokio::test]
    async fn pairs_then_calls_only_the_pinned_host() {
        let host_id = Identity::generate().unwrap();
        let client_id = Identity::generate().unwrap();
        let (port, pinned) = fake::start(&host_id, "7KQ2M9XD4RTBW1HZ").await;
        let address = format!("127.0.0.1:{port}");
        // An address that doesn't answer first: pairing moves on to the next.
        let dead = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let dead_addr = format!("127.0.0.1:{}", dead.local_addr().unwrap().port());
        drop(dead);
        let both = addresses(&format!("{dead_addr}\n{address}, {address}"));
        assert_eq!(both, [dead_addr.clone(), address.clone()]);
        let address = [address];

        let err = pair(&client_id, &address, "7KQ2-M9XD-4RTB-W1HA", "Lyrica Local").await.unwrap_err();
        assert!(err.to_string().contains("pairing_failed"), "{err}");
        assert!(pair(&client_id, &address, "not a code", "x").await.is_err());

        let pin = pair(&client_id, &both, "7kq2-m9xd-4rtb-wihz", "Lyrica Local").await.unwrap();
        assert_eq!(pin.name, "fake-host");
        assert_eq!(pin.addresses, both);
        assert_eq!(pin.fingerprint, host_id.fingerprint().unwrap());
        assert_eq!(*pinned.lock().unwrap(), vec![client_id.fingerprint().unwrap()]);

        let host = Host::new(&client_id, pin.clone()).unwrap();
        assert_eq!(host.status().await.unwrap()["state"], "running");

        // The same address with another key behind it.
        let other = Pin { fingerprint: Identity::generate().unwrap().fingerprint().unwrap(), ..pin };
        let err = Host::new(&client_id, other).unwrap().status().await.unwrap_err();
        assert_eq!(err.to_string(), IDENTITY_CHANGED);
    }
}
