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

// Schannel may select the cross-signed R1 path. native-tls compares full DER,
// so recognize this one encoding only while the filtered bundle trusts R1.
// Source: https://pki.goog/repo/certs/gtsr1x.der
// Remove when the cross-sign disappears or before expiry on 2028-01-28.
#[cfg(any(windows, test))]
const GTS_R1_CROSS: &[u8] = include_bytes!("gtsr1x.der");

#[cfg(any(windows, test))]
const GTS_R1_SHA256: &str = "d947432abde7b7fa90fc2e6b59101b1280e0e1c7e4e40fa3c6887fff57a7f4cf";

#[cfg(any(windows, test))]
fn windows_roots(
    roots: impl Iterator<Item = &'static [u8]>,
) -> impl Iterator<Item = &'static [u8]> {
    roots.flat_map(|root| {
        let alias = (format!("{:x}", Sha256::digest(root)) == GTS_R1_SHA256
            && format!("{:x}", Sha256::digest(GTS_R1_CROSS))
                == "3ee0278df71fa3c125c4cd487f01d774694e6fc57e0cd94c24efd769133918e5"
            && !WITHDRAWN_ROOTS.contains(&Sha256::digest(GTS_R1_CROSS).into()))
        .then_some(GTS_R1_CROSS);
        std::iter::once(root).chain(alias)
    })
}

/// A current, app-owned trust bundle for both Engine.IO polling and WebSocket.
/// No OS or user-added root can silently reinstate an explicitly withdrawn root.
pub fn channel_tls_connector() -> Result<native_tls::TlsConnector, native_tls::Error> {
    let roots = trusted_roots();
    #[cfg(windows)]
    let roots = windows_roots(roots);
    connector_with_roots(roots)
}

fn connector_with_roots<'a>(
    roots: impl Iterator<Item = &'a [u8]>,
) -> Result<native_tls::TlsConnector, native_tls::Error> {
    let mut builder = native_tls::TlsConnector::builder();
    builder.disable_built_in_roots(true);
    for der in roots {
        builder.add_root_certificate(native_tls::Certificate::from_der(der)?);
    }
    builder.build()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    #[ignore = "requires generated loopback identities: node scripts/test-native-tls.cjs"]
    fn loopback_verifies_chain_and_hostname() {
        let cases: serde_json::Value =
            serde_json::from_str(&std::env::var("KEEPER_TLS_CASES").unwrap()).unwrap();
        let pem = std::fs::read(std::env::var("KEEPER_TLS_ROOT").unwrap()).unwrap();
        let der = native_tls::Certificate::from_pem(&pem)
            .unwrap()
            .to_der()
            .unwrap();
        let connector = connector_with_roots(std::iter::once(der.as_slice())).unwrap();
        for case in cases.as_array().unwrap() {
            let stream = std::net::TcpStream::connect(format!(
                "127.0.0.1:{}",
                case["port"].as_u64().unwrap()
            ))
            .unwrap();
            stream
                .set_read_timeout(Some(std::time::Duration::from_secs(5)))
                .unwrap();
            let result = connector.connect("localhost", stream);
            assert_eq!(
                result.is_ok(),
                case["accepted"].as_bool().unwrap(),
                "{}",
                case["name"]
            );
        }
        // Even a CA present in this process's OS trust override must not become
        // trusted by the production channel's exclusive app-owned bundle.
        let port = cases[0]["port"].as_u64().unwrap();
        let stream = std::net::TcpStream::connect(format!("127.0.0.1:{port}")).unwrap();
        assert!(native_tls::TlsConnector::new()
            .unwrap()
            .connect("localhost", stream)
            .is_ok());
        let stream = std::net::TcpStream::connect(format!("127.0.0.1:{port}")).unwrap();
        assert!(channel_tls_connector()
            .unwrap()
            .connect("localhost", stream)
            .is_err());
    }

    #[test]
    fn windows_alias_requires_the_exact_filtered_root() {
        let original = trusted_roots()
            .find(|der| format!("{:x}", Sha256::digest(der)) == GTS_R1_SHA256)
            .unwrap();
        let mut expected: Vec<_> = trusted_roots().collect();
        let index = expected.iter().position(|&der| der == original).unwrap();
        expected.insert(index + 1, GTS_R1_CROSS);
        assert!(windows_roots(trusted_roots()).eq(expected));

        let without_r1 = || trusted_roots().filter(|&der| der != original);
        assert!(windows_roots(without_r1()).eq(without_r1()));

        // Exact DER Subject and SubjectPublicKeyInfo ranges in the two pinned certificates.
        assert_eq!(&original[148..221], &GTS_R1_CROSS[167..240]);
        assert_eq!(&original[221..771], &GTS_R1_CROSS[240..790]);
        assert_eq!(
            format!("{:x}", Sha256::digest(&GTS_R1_CROSS[240..790])),
            "871a9194f4eed5b312ff40c84c1d524aed2f778bbff25f138cf81f680a7adc67"
        );
    }

    #[test]
    fn current_bundle_excludes_all_incident_roots() {
        let roots: Vec<_> = trusted_roots().collect();
        assert!(roots.len() > 100);
        for withdrawn in [
            include_bytes!("fixtures/withdrawn-public-roots/emSign_Root_CA_-_C1.der").as_slice(),
            include_bytes!("fixtures/withdrawn-public-roots/emSign_ECC_Root_CA_-_G3.der")
                .as_slice(),
            include_bytes!("fixtures/withdrawn-public-roots/emSign_ECC_Root_CA_-_C3.der")
                .as_slice(),
        ] {
            assert!(!roots.contains(&withdrawn));
        }
        for root in roots {
            let fingerprint: [u8; 32] = Sha256::digest(root).into();
            assert!(!WITHDRAWN_ROOTS.contains(&fingerprint));
            native_tls::Certificate::from_der(root).unwrap();
        }
        channel_tls_connector().unwrap();
    }
}
