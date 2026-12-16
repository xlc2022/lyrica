//! Pairing with a model host (host/PAIRING.md): code normalising, the
//! HKDF key and the two proofs. Network and TLS are in `tls` and `host`.

use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use hkdf::Hkdf;
use hmac::{Hmac, KeyInit, Mac};
use sha2::Sha256;
use subtle::ConstantTimeEq;

const ALPHABET: &[u8] = b"0123456789ABCDEFGHJKMNPQRSTVWXYZ";

/// Normalises a typed code: upper case, no `-` or whitespace, O→0, I and
/// L→1. `None` unless the result is 16 symbols of Crockford's alphabet.
pub fn normalise_code(typed: &str) -> Option<String> {
    let mut out = String::with_capacity(16);
    for c in typed.chars() {
        if c == '-' || c.is_whitespace() {
            continue;
        }
        let c = match c.to_ascii_uppercase() {
            'O' => '0',
            'I' | 'L' => '1',
            c => c,
        };
        if !c.is_ascii() || !ALPHABET.contains(&(c as u8)) {
            return None;
        }
        out.push(c);
    }
    (out.len() == 16).then_some(out)
}

fn key(code: &str) -> [u8; 32] {
    let hk = Hkdf::<Sha256>::new(Some(&[]), code.as_bytes());
    let mut k = [0u8; 32];
    hk.expand(b"lyrica-pair-v1", &mut k).expect("32 bytes is a valid HKDF length");
    k
}

fn proof(code: &str, side: &str, host_fp: &str, client_fp: &str, nonce: &str) -> String {
    let mut mac = <Hmac<Sha256> as KeyInit>::new_from_slice(&key(code)).expect("HMAC takes any key length");
    mac.update(format!("lyrica-pair-v1/{side}\n{host_fp}\n{client_fp}\n{nonce}").as_bytes());
    URL_SAFE_NO_PAD.encode(mac.finalize().into_bytes())
}

pub fn client_proof(code: &str, host_fp: &str, client_fp: &str, nonce: &str) -> String {
    proof(code, "client", host_fp, client_fp, nonce)
}

/// The host's side of the proof, for a fake host in tests.
#[cfg(test)]
pub fn host_proof_for_tests(code: &str, host_fp: &str, client_fp: &str, nonce: &str) -> String {
    proof(code, "host", host_fp, client_fp, nonce)
}

/// Checks the host's answer in constant time.
pub fn host_proof_ok(code: &str, host_fp: &str, client_fp: &str, nonce: &str, got: &str) -> bool {
    let want = proof(code, "host", host_fp, client_fp, nonce);
    want.len() == got.len() && bool::from(want.as_bytes().ct_eq(got.as_bytes()))
}

/// 32 random bytes as base64url, the client's nonce.
pub fn new_nonce() -> String {
    let mut b = [0u8; 32];
    rand::fill(&mut b);
    URL_SAFE_NO_PAD.encode(b)
}

#[cfg(test)]
mod tests {
    use super::*;

    // The test vector in host/PAIRING.md.
    const CODE: &str = "7KQ2M9XD4RTBW1HZ";
    const HOST: &str = "1111111111111111111111111111111111111111111111111111111111111111";
    const CLIENT: &str = "2222222222222222222222222222222222222222222222222222222222222222";
    const NONCE: &str = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";

    #[test]
    fn matches_the_pairing_md_vector() {
        let k: String = key(CODE).iter().map(|b| format!("{b:02x}")).collect();
        assert_eq!(k, "8551f07be59ec35fb366df9d9636af19c0eb255f91a8f68e50438a24ffc4c508");
        assert_eq!(client_proof(CODE, HOST, CLIENT, NONCE), "acKMiH71_UsFFMT2FChTk49sf1unJSbzakH9g2jZpbY");
        assert!(host_proof_ok(CODE, HOST, CLIENT, NONCE, "an8T3niOqqc4RbFGohVv7KASZd_iq2rLT4l6gaCy_l4"));
        assert!(!host_proof_ok(CODE, HOST, CLIENT, NONCE, "an8T3niOqqc4RbFGohVv7KASZd_iq2rLT4l6gaCy_l5"));
    }

    #[test]
    fn normalises_typed_codes() {
        assert_eq!(normalise_code("7kq2-m9xd 4rtb-w1hz").as_deref(), Some(CODE));
        assert_eq!(normalise_code("OIL0-0000-0000-0000").as_deref(), Some("0110000000000000"));
        assert_eq!(normalise_code("7KQ2-M9XD-4RTB-W1H"), None);
        assert_eq!(normalise_code("7KQ2-M9XD-4RTB-W1HU"), None);
    }
}
