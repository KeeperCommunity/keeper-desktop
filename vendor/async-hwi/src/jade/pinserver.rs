use sha2::{Digest, Sha256};

// SHA-256 of the public DER roots withdrawn in the October 2026 incident.
// Keep these exclusions even when a bundle or OS still contains the certificates.
const WITHDRAWN_ROOTS: [[u8; 32]; 3] = [
    [
        0x12, 0x56, 0x09, 0xaa, 0x30, 0x1d, 0xa0, 0xa2, 0x49, 0xb9, 0x7a, 0x82, 0x39, 0xcb, 0x6a,
        0x34, 0x21, 0x6f, 0x44, 0xdc, 0xac, 0x9f, 0x39, 0x54, 0xb1, 0x42, 0x92, 0xf2, 0xe8, 0xc8,
        0x60, 0x8f,
    ],
    [
        0x86, 0xa1, 0xec, 0xba, 0x08, 0x9c, 0x4a, 0x8d, 0x3b, 0xbe, 0x27, 0x34, 0xc6, 0x12, 0xba,
        0x34, 0x1d, 0x81, 0x3e, 0x04, 0x3c, 0xf9, 0xe8, 0xa8, 0x62, 0xcd, 0x5c, 0x57, 0xa3, 0x6b,
        0xbe, 0x6b,
    ],
    [
        0xbc, 0x4d, 0x80, 0x9b, 0x15, 0x18, 0x9d, 0x78, 0xdb, 0x3e, 0x1d, 0x8c, 0xf4, 0xf9, 0x72,
        0x6a, 0x79, 0x5d, 0xa1, 0x64, 0x3c, 0xa5, 0xf1, 0x35, 0x8e, 0x1d, 0xdb, 0x0e, 0xdc, 0x0d,
        0x7e, 0xb3,
    ],
];

fn trusted_roots() -> impl Iterator<Item = &'static [u8]> {
    webpki_root_certs::TLS_SERVER_ROOT_CERTS
        .iter()
        .map(|der| der.as_ref())
        .filter(|der| {
            let fingerprint: [u8; 32] = Sha256::digest(der).into();
            !WITHDRAWN_ROOTS.contains(&fingerprint)
        })
}

use super::api;

// Use the reviewed Mozilla bundle on every platform, not OS-specific trust.
fn client_with_roots<'a>(roots: impl Iterator<Item = &'a [u8]>) -> reqwest::Client {
    reqwest::Client::builder()
        .tls_backend_rustls()
        .tls_certs_only(roots.map(|der| {
            reqwest::Certificate::from_der(der).expect("bundled root certificate must be valid DER")
        }))
        .build()
        .expect("Jade TLS verifier initialization failed")
}

pub struct PinServerClient {
    pub client: reqwest::Client,
}

impl Default for PinServerClient {
    fn default() -> Self {
        Self::new()
    }
}

impl PinServerClient {
    pub fn new() -> Self {
        Self {
            client: client_with_roots(trusted_roots()),
        }
    }

    pub async fn request<D>(&self, req: api::PinServerRequestParams) -> Result<D, Error>
    where
        D: serde::de::DeserializeOwned,
    {
        let url = match &req.urls {
            api::PinServerUrls::Array(urls) => urls.first().ok_or(Error::NoUrlProvided)?,
            api::PinServerUrls::Object { url, .. } => url,
        };

        let res = self.client.post(url).json(&req.data).send().await?;

        if res.status().is_success() {
            res.json().await.map_err(Error::from)
        } else {
            Err(Error::Server(format!("{:?}", res)))
        }
    }
}

#[derive(Debug)]
pub enum Error {
    NoUrlProvided,
    Client(reqwest::Error),
    Server(String),
}

impl From<reqwest::Error> for Error {
    fn from(e: reqwest::Error) -> Self {
        Self::Client(e)
    }
}

#[cfg(test)]
mod trust_tests {
    use super::*;
    use std::convert::TryFrom;

    #[test]
    #[ignore = "requires generated incident public-key certificates"]
    fn explicitly_trusted_ca_cannot_reinstate_compromised_public_keys() {
        use rustls_pki_types::{CertificateDer, UnixTime};
        let root = CertificateDer::from(
            std::fs::read(std::env::var("KEEPER_TLS_ROOT_DER").unwrap()).unwrap(),
        );
        let anchors = [webpki::anchor_from_trusted_cert(&root).unwrap()];
        let directory = std::env::var("KEEPER_TLS_INCIDENT_DIR").unwrap();
        let mut checked = 0;
        for entry in std::fs::read_dir(directory).unwrap() {
            let path = entry.unwrap().path();
            if path.extension().and_then(|ext| ext.to_str()) != Some("der") {
                continue;
            }
            let cert = CertificateDer::from(std::fs::read(path).unwrap());
            let end = webpki::EndEntityCert::try_from(&cert).unwrap();
            let result = end.verify_for_usage(
                webpki::ALL_VERIFICATION_ALGS,
                &anchors,
                &[],
                UnixTime::since_unix_epoch(
                    std::time::SystemTime::now()
                        .duration_since(std::time::UNIX_EPOCH)
                        .unwrap(),
                ),
                webpki::KeyUsage::server_auth(),
                None,
                None,
            );
            assert!(matches!(result, Err(webpki::Error::CertDistrusted)));
            checked += 1;
        }
        assert_eq!(checked, 8);
    }

    #[tokio::test]
    #[ignore = "requires generated loopback identities: node scripts/test-native-tls.cjs"]
    async fn loopback_verifies_chain_and_hostname() {
        let cases: serde_json::Value =
            serde_json::from_str(&std::env::var("KEEPER_TLS_CASES").unwrap()).unwrap();
        let der = std::fs::read(std::env::var("KEEPER_TLS_ROOT_DER").unwrap()).unwrap();
        let client = client_with_roots(std::iter::once(der.as_slice()));
        for case in cases.as_array().unwrap() {
            let url = format!("https://localhost:{}/", case["port"].as_u64().unwrap());
            let result = client.get(&url).send().await;
            assert_eq!(
                result.is_ok(),
                case["accepted"].as_bool().unwrap(),
                "{}",
                case["name"]
            );
        }
        let port = cases[0]["port"].as_u64().unwrap();
        assert!(PinServerClient::new()
            .client
            .get(format!("https://localhost:{port}/"))
            .send()
            .await
            .is_err());
    }
}
