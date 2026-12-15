//! The pinned mutual-TLS connection to a model host (host/PAIRING.md):
//! the client's own key and certificate, the host's SPKI fingerprint, and
//! a rustls verifier that accepts only the pinned key.

use std::sync::{Arc, Mutex};

use rustls::client::danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier};
use rustls::crypto::{CryptoProvider, WebPkiSupportedAlgorithms};
use rustls::pki_types::{CertificateDer, PrivateKeyDer, PrivatePkcs8KeyDer, ServerName, UnixTime};
use rustls::{DigitallySignedStruct, SignatureScheme};
use sha2::{Digest, Sha256};
use zeroize::Zeroizing;

/// The error a pin mismatch closes the connection with.
pub const IDENTITY_CHANGED: &str = "Host identity changed. Pair again.";

/// The client's long-lived key and self-signed certificate, both DER.
pub struct Identity {
    pub cert: Vec<u8>,
    pub key: Zeroizing<Vec<u8>>,
}

impl Identity {
    /// A new ECDSA P-256 key and a self-signed certificate for it.
    pub fn generate() -> anyhow::Result<Self> {
        let key = rcgen::KeyPair::generate_for(&rcgen::PKCS_ECDSA_P256_SHA256)?;
        let params = rcgen::CertificateParams::new(vec!["lyrica-local".to_string()])?;
        let cert = params.self_signed(&key)?;
        Ok(Self { cert: cert.der().to_vec(), key: Zeroizing::new(key.serialize_der()) })
    }

    pub fn fingerprint(&self) -> anyhow::Result<String> {
        spki_fingerprint(&self.cert)
    }
}

/// SHA-256 of the certificate's DER SubjectPublicKeyInfo, as lowercase hex.
pub fn spki_fingerprint(der: &[u8]) -> anyhow::Result<String> {
    let (_, cert) = x509_parser::parse_x509_certificate(der).map_err(|_| anyhow::anyhow!("Unreadable certificate."))?;
    let digest = Sha256::digest(cert.public_key().raw);
    Ok(digest.iter().map(|b| format!("{b:02x}")).collect())
}

/// What the verifier accepts: one pinned fingerprint, or, while pairing,
/// any key, recording its fingerprint for the proof.
#[derive(Clone)]
pub enum Trust {
    Pinned(String),
    Pairing(Arc<Mutex<Option<String>>>),
}

#[derive(Debug)]
struct PinVerifier {
    pinned: Option<String>,
    seen: Option<Arc<Mutex<Option<String>>>>,
    algorithms: WebPkiSupportedAlgorithms,
}

impl ServerCertVerifier for PinVerifier {
    fn verify_server_cert(
        &self,
        end_entity: &CertificateDer<'_>,
        _intermediates: &[CertificateDer<'_>],
        _server_name: &ServerName<'_>,
        _ocsp: &[u8],
        _now: UnixTime,
    ) -> Result<ServerCertVerified, rustls::Error> {
        let fp = spki_fingerprint(end_entity).map_err(|_| rustls::Error::General("unreadable host certificate".into()))?;
        if let Some(seen) = &self.seen {
            *seen.lock().unwrap_or_else(|p| p.into_inner()) = Some(fp);
            return Ok(ServerCertVerified::assertion());
        }
        match &self.pinned {
            Some(pin) if pin == &fp => Ok(ServerCertVerified::assertion()),
            _ => Err(rustls::Error::General(IDENTITY_CHANGED.into())),
        }
    }

    fn verify_tls12_signature(
        &self,
        _message: &[u8],
        _cert: &CertificateDer<'_>,
        _dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        // Only TLS 1.3 is offered (host/PAIRING.md).
        Err(rustls::Error::PeerIncompatible(rustls::PeerIncompatible::Tls12NotOffered))
    }

    fn verify_tls13_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        // The host proves it holds the pinned key's private half.
        rustls::crypto::verify_tls13_signature(message, cert, dss, &self.algorithms)
    }

    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        self.algorithms.supported_schemes()
    }
}

fn provider() -> Arc<CryptoProvider> {
    Arc::new(rustls::crypto::aws_lc_rs::default_provider())
}

/// A rustls client config: TLS 1.3 only, the client certificate always
/// sent, the host checked by `trust`, no session resumption.
pub fn client_config(id: &Identity, trust: Trust) -> anyhow::Result<rustls::ClientConfig> {
    let provider = provider();
    let (pinned, seen) = match trust {
        Trust::Pinned(fp) => (Some(fp), None),
        Trust::Pairing(seen) => (None, Some(seen)),
    };
    let verifier = Arc::new(PinVerifier { pinned, seen, algorithms: provider.signature_verification_algorithms });
    let key = PrivateKeyDer::Pkcs8(PrivatePkcs8KeyDer::from(id.key.to_vec()));
    let mut config = rustls::ClientConfig::builder_with_provider(provider)
        .with_protocol_versions(&[&rustls::version::TLS13])?
        .dangerous()
        .with_custom_certificate_verifier(verifier)
        .with_client_auth_cert(vec![CertificateDer::from(id.cert.clone())], key)?;
    config.resumption = rustls::client::Resumption::disabled();
    Ok(config)
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    /// A TLS 1.3 server with its own identity that reads whatever arrives.
    async fn server(id: &Identity) -> (u16, tokio::task::JoinHandle<Vec<u8>>) {
        let key = PrivateKeyDer::Pkcs8(PrivatePkcs8KeyDer::from(id.key.to_vec()));
        let config = rustls::ServerConfig::builder_with_provider(provider())
            .with_protocol_versions(&[&rustls::version::TLS13])
            .unwrap()
            .with_no_client_auth()
            .with_single_cert(vec![CertificateDer::from(id.cert.clone())], key)
            .unwrap();
        let acceptor = tokio_rustls::TlsAcceptor::from(Arc::new(config));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let task = tokio::spawn(async move {
            let (tcp, _) = listener.accept().await.unwrap();
            let mut got = Vec::new();
            if let Ok(mut tls) = acceptor.accept(tcp).await {
                let _ = tls.read_to_end(&mut got).await;
            }
            got
        });
        (port, task)
    }

    async fn connect(port: u16, config: rustls::ClientConfig) -> std::io::Result<()> {
        let connector = tokio_rustls::TlsConnector::from(Arc::new(config));
        let tcp = tokio::net::TcpStream::connect(("127.0.0.1", port)).await?;
        let mut tls = connector.connect(ServerName::try_from("host").unwrap(), tcp).await?;
        tls.write_all(b"GET /v1/models HTTP/1.1\r\n\r\n").await?;
        tls.shutdown().await
    }

    #[tokio::test]
    async fn a_different_key_closes_the_connection_before_a_byte_is_sent() {
        let host = Identity::generate().unwrap();
        let client = Identity::generate().unwrap();
        let other = Identity::generate().unwrap().fingerprint().unwrap();
        let (port, task) = server(&host).await;
        let err = connect(port, client_config(&client, Trust::Pinned(other)).unwrap()).await.unwrap_err();
        assert!(err.to_string().contains(IDENTITY_CHANGED), "{err}");
        assert!(task.await.unwrap().is_empty());
    }

    #[tokio::test]
    async fn the_pinned_key_connects_and_pairing_records_it() {
        let host = Identity::generate().unwrap();
        let client = Identity::generate().unwrap();
        let (port, task) = server(&host).await;
        connect(port, client_config(&client, Trust::Pinned(host.fingerprint().unwrap())).unwrap()).await.unwrap();
        assert!(!task.await.unwrap().is_empty());

        let seen = Arc::new(Mutex::new(None));
        let (port, task) = server(&host).await;
        connect(port, client_config(&client, Trust::Pairing(seen.clone())).unwrap()).await.unwrap();
        task.await.unwrap();
        assert_eq!(seen.lock().unwrap().clone(), Some(host.fingerprint().unwrap()));
    }
}
