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
    HostError {
        status,
        code: e["code"].as_str().unwrap_or("error").to_string(),
        message: e["message"].as_str().unwrap_or("").to_string(),
    }
    .into()
}

/// The machine's name, for the name the host's dashboard shows.
pub fn machine_name() -> String {
    rustix::system::uname().nodename().to_string_lossy().into_owned()
}

/// Pairs with the host at `address` (host/PAIRING.md, "The exchange").
pub async fn pair(id: &Identity, address: &str, typed_code: &str, name: &str) -> Result<Pin> {
    let code = pairing::normalise_code(typed_code).ok_or_else(|| anyhow!("Not a pairing code."))?;
    let seen = Arc::new(Mutex::new(None));
    let http = client(id, Trust::Pairing(seen.clone()), Some(Duration::from_secs(30)))?;
    let url = base(address);
    // The handshake alone gives the host's fingerprint; the answer
    // (401 unpaired) is not read.
    http.get(format!("{url}/host/v1/status")).send().await.map_err(transport)?;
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
    let host_name = v["host"]["name"].as_str().unwrap_or(address).chars().take(80).collect();
    Ok(Pin { name: host_name, fingerprint: host_fp, addresses: vec![address.trim().to_string()] })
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
    Tool { index: usize, id: Option<String>, name: Option<String>, arguments: String },
    Usage { prompt: u64, completion: u64 },
    Finish(String),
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
        let r = self
            .send(|c, u| c.post(format!("{u}/v1/chat/completions")).header("X-Lyrica-Job", job).json(&body))
            .await?;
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
                let Some(data) = line.trim_end().strip_prefix("data:") else { continue };
                let data = data.trim_start();
                if data == "[DONE]" {
                    return Ok(());
                }
                let Ok(v) = serde_json::from_str::<Value>(data) else { continue };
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

    /// `POST /host/v1/koharu/read`.
    pub async fn koharu_read(&self, body: Value, job: &str) -> Result<Value> {
        self.json(|c, u| c.post(format!("{u}/host/v1/koharu/read")).header("X-Lyrica-Job", job).json(&body)).await
    }

    /// `POST /host/v1/koharu/letter`: the lettered PNG and the
    /// `Koharu-Lettered` report.
    pub async fn koharu_letter(&self, body: Value, job: &str) -> Result<(Vec<u8>, Value)> {
        let r = self
            .send(|c, u| c.post(format!("{u}/host/v1/koharu/letter")).header("X-Lyrica-Job", job).json(&body))
            .await?;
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
            fn verify_client_cert(&self, _: &CertificateDer<'_>, _: &[CertificateDer<'_>], _: UnixTime) -> Result<ClientCertVerified, rustls::Error> {
                Ok(ClientCertVerified::assertion())
            }
            fn verify_tls12_signature(&self, _: &[u8], _: &CertificateDer<'_>, _: &DigitallySignedStruct) -> Result<rustls::client::danger::HandshakeSignatureValid, rustls::Error> {
                Err(rustls::Error::General("tls12".into()))
            }
            fn verify_tls13_signature(&self, m: &[u8], c: &CertificateDer<'_>, d: &DigitallySignedStruct) -> Result<rustls::client::danger::HandshakeSignatureValid, rustls::Error> {
                rustls::crypto::verify_tls13_signature(m, c, d, &rustls::crypto::ring::default_provider().signature_verification_algorithms)
            }
            fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
                rustls::crypto::ring::default_provider().signature_verification_algorithms.supported_schemes()
            }
        }

        /// Starts the host; returns its port and the pinned client prints.
        pub async fn start(id: &Identity, code: &'static str) -> (u16, Arc<Mutex<Vec<String>>>) {
            let key = PrivateKeyDer::Pkcs8(PrivatePkcs8KeyDer::from(id.key.to_vec()));
            let config = rustls::ServerConfig::builder_with_provider(Arc::new(rustls::crypto::ring::default_provider()))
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
            tokio::spawn(async move {
                loop {
                    let Ok((tcp, _)) = listener.accept().await else { return };
                    let Ok(mut tls) = acceptor.accept(tcp).await else { continue };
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
                        (200, serde_json::json!({ "name": "fake-host", "state": "running" }))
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
                }
            });
            (port, pinned)
        }
    }

    #[tokio::test]
    async fn pairs_then_calls_only_the_pinned_host() {
        let host_id = Identity::generate().unwrap();
        let client_id = Identity::generate().unwrap();
        let (port, pinned) = fake::start(&host_id, "7KQ2M9XD4RTBW1HZ").await;
        let address = format!("127.0.0.1:{port}");

        let err = pair(&client_id, &address, "7KQ2-M9XD-4RTB-W1HA", "Lyrica Local").await.unwrap_err();
        assert!(err.to_string().contains("pairing_failed"), "{err}");
        assert!(pair(&client_id, &address, "not a code", "x").await.is_err());

        let pin = pair(&client_id, &address, "7kq2-m9xd-4rtb-wihz", "Lyrica Local").await.unwrap();
        assert_eq!(pin.name, "fake-host");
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
