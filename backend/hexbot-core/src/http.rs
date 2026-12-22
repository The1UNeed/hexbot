//! Shared HTTP transport; callers retain their status and error contracts.
use crate::{Error, Result};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::{sync::Arc, time::Duration};
use tokio_rustls::rustls::{
    self, CertificateError, DigitallySignedStruct, SignatureScheme,
    client::danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier},
    crypto::CryptoProvider,
    pki_types::{CertificateDer, ServerName, UnixTime},
};

pub fn client(seconds: u64, redirects: usize) -> reqwest::Result<reqwest::Client> {
    reqwest::Client::builder()
        .timeout(Duration::from_secs(seconds))
        .redirect(if redirects == 0 {
            reqwest::redirect::Policy::none()
        } else {
            reqwest::redirect::Policy::limited(redirects)
        })
        .build()
}

/// For a server on this computer: never through a proxy, never redirected.
pub fn direct_client(seconds: u64) -> reqwest::Result<reqwest::Client> {
    reqwest::Client::builder()
        .timeout(Duration::from_secs(seconds))
        .redirect(reqwest::redirect::Policy::none())
        .no_proxy()
        .build()
}

/// A client for a server on a Unix socket, such as Voice's vLLM: never the
/// network, a proxy or a redirect.
#[cfg(unix)]
pub fn socket_client(path: &std::path::Path, seconds: u64) -> reqwest::Result<reqwest::Client> {
    reqwest::Client::builder()
        .timeout(Duration::from_secs(seconds))
        .redirect(reqwest::redirect::Policy::none())
        .no_proxy()
        .unix_socket(path)
        .build()
}
/// No Unix sockets here: the client refuses the plain `http` address it is
/// given, so nothing is sent anywhere else.
#[cfg(not(unix))]
pub fn socket_client(_: &std::path::Path, seconds: u64) -> reqwest::Result<reqwest::Client> {
    reqwest::Client::builder()
        .timeout(Duration::from_secs(seconds))
        .redirect(reqwest::redirect::Policy::none())
        .no_proxy()
        .https_only(true)
        .build()
}

/// Accepts a server's certificate without asking a public authority: the one
/// with this SHA-256 fingerprint, or any when there is none. The server still
/// proves that it holds the certificate's key.
#[derive(Debug)]
struct OwnCertificate {
    fingerprint: Option<String>,
    provider: Arc<CryptoProvider>,
}

impl ServerCertVerifier for OwnCertificate {
    fn verify_server_cert(
        &self,
        end_entity: &CertificateDer<'_>,
        _intermediates: &[CertificateDer<'_>],
        _server_name: &ServerName<'_>,
        _ocsp_response: &[u8],
        _now: UnixTime,
    ) -> std::result::Result<ServerCertVerified, rustls::Error> {
        match &self.fingerprint {
            Some(trusted) if *trusted != certificate_fingerprint(end_entity) => {
                Err(CertificateError::ApplicationVerificationFailure.into())
            }
            _ => Ok(ServerCertVerified::assertion()),
        }
    }
    fn verify_tls12_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> std::result::Result<HandshakeSignatureValid, rustls::Error> {
        rustls::crypto::verify_tls12_signature(
            message,
            cert,
            dss,
            &self.provider.signature_verification_algorithms,
        )
    }
    fn verify_tls13_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> std::result::Result<HandshakeSignatureValid, rustls::Error> {
        rustls::crypto::verify_tls13_signature(
            message,
            cert,
            dss,
            &self.provider.signature_verification_algorithms,
        )
    }
    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        self.provider
            .signature_verification_algorithms
            .supported_schemes()
    }
}

/// TLS that accepts only the certificate with this fingerprint, or any
/// certificate when there is none: for a server on this computer, or to read
/// a certificate before the user decides about it.
pub fn own_certificate_tls(
    fingerprint: Option<&str>,
) -> std::result::Result<rustls::ClientConfig, rustls::Error> {
    let provider = Arc::new(rustls::crypto::ring::default_provider());
    Ok(
        rustls::ClientConfig::builder_with_provider(provider.clone())
            .with_safe_default_protocol_versions()?
            .dangerous()
            .with_custom_certificate_verifier(Arc::new(OwnCertificate {
                fingerprint: fingerprint.map(str::to_owned),
                provider,
            }))
            .with_no_client_auth(),
    )
}

/// For a server whose certificate the user trusted: that certificate and no
/// other, reached directly and never redirected.
pub fn trusting_client(seconds: u64, fingerprint: &str) -> Result<reqwest::Client> {
    let unavailable = || Error::new(5200, "HTTP client unavailable");
    let tls = own_certificate_tls(Some(fingerprint)).map_err(|_| unavailable())?;
    reqwest::Client::builder()
        .timeout(Duration::from_secs(seconds))
        .redirect(reqwest::redirect::Policy::none())
        .no_proxy()
        .use_preconfigured_tls(tls)
        .build()
        .map_err(|_| unavailable())
}

/// A certificate's SHA-256 fingerprint, written `AB:CD:…` as browsers and
/// OpenSSL show it.
fn certificate_fingerprint(der: &[u8]) -> String {
    fingerprint_text(&Sha256::digest(der))
}

fn fingerprint_text(bytes: &[u8]) -> String {
    bytes
        .iter()
        .map(|byte| format!("{byte:02X}"))
        .collect::<Vec<_>>()
        .join(":")
}

/// A SHA-256 fingerprint as typed or saved, with or without colons, or None
/// when it is not one.
pub fn fingerprint(raw: &str) -> Option<String> {
    let digits = raw.trim().replace(':', "");
    if digits.len() != 64 || !digits.bytes().all(|b| b.is_ascii_hexdigit()) {
        return None;
    }
    let bytes = (0..64)
        .step_by(2)
        .map(|i| u8::from_str_radix(&digits[i..i + 2], 16).ok())
        .collect::<Option<Vec<_>>>()?;
    Some(fingerprint_text(&bytes))
}

/// The fingerprint of the certificate `address` answers with. Nothing is sent
/// after the handshake.
pub async fn read_certificate(address: &str) -> Option<String> {
    let url = url::Url::parse(address).ok()?;
    let host = url.host_str()?.trim_matches(['[', ']']).to_owned();
    let port = url.port_or_known_default()?;
    let name = ServerName::try_from(host.clone()).ok()?;
    let tls = own_certificate_tls(None).ok()?;
    let stream = tokio::time::timeout(Duration::from_secs(10), async {
        let tcp = tokio::net::TcpStream::connect((host.as_str(), port))
            .await
            .ok()?;
        tokio_rustls::TlsConnector::from(Arc::new(tls))
            .connect(name, tcp)
            .await
            .ok()
    })
    .await
    .ok()??;
    let certificate = stream.get_ref().1.peer_certificates()?.first()?;
    Some(certificate_fingerprint(certificate))
}

/// Whether a request stopped at the server's certificate, before anything in
/// it was sent.
pub fn certificate_refused(error: &reqwest::Error) -> bool {
    let mut cause = std::error::Error::source(error);
    while let Some(error) = cause {
        if let Some(rustls::Error::InvalidCertificate(_)) = error.downcast_ref() {
            return true;
        }
        // An io::Error's own source skips the error it wraps.
        cause = match error
            .downcast_ref::<std::io::Error>()
            .and_then(|e| e.get_ref())
        {
            Some(wrapped) => Some(wrapped),
            None => error.source(),
        };
    }
    false
}

pub fn error(error: reqwest::Error, code: i64, messages: [&str; 3]) -> Error {
    Error::new(
        code,
        messages[if error.is_timeout() {
            0
        } else if error.is_connect() {
            1
        } else {
            2
        }],
    )
}

pub async fn bytes(
    mut response: reqwest::Response,
    limit: usize,
    transport: impl Fn(reqwest::Error) -> Error,
    oversized: Error,
) -> Result<Vec<u8>> {
    if response.content_length().is_some_and(|n| n > limit as u64) {
        return Err(oversized);
    }
    let mut body = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(&transport)? {
        if chunk.len() > limit.saturating_sub(body.len()) {
            return Err(oversized);
        }
        body.extend_from_slice(&chunk);
    }
    Ok(body)
}

pub async fn json(
    response: reqwest::Response,
    limit: usize,
    transport: impl Fn(reqwest::Error) -> Error,
    oversized: Error,
    invalid: Error,
) -> Result<Value> {
    let body = bytes(response, limit, transport, oversized).await?;
    serde_json::from_slice(&body).map_err(|_| invalid)
}
