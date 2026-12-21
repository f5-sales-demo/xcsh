use std::{net::TcpListener, thread};

use openssl::{
	asn1::Asn1Integer,
	pkey::{PKey, Private},
	rsa::Rsa,
	ssl::SslAcceptor,
	x509::{
		X509NameBuilder,
		extension::{BasicConstraints, ExtendedKeyUsage, KeyUsage, SubjectAlternativeName},
	},
};

use super::*;

#[test]
fn sends_the_exact_route_and_probe_id() {
	#[derive(Default)]
	struct Connection {
		written: Vec<u8>,
		response: io::Cursor<&'static [u8]>,
	}
	impl Read for Connection {
		fn read(&mut self, bytes: &mut [u8]) -> io::Result<usize> {
			self.response.read(bytes)
		}
	}
	impl Write for Connection {
		fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
			self.written.write(bytes)
		}
		fn flush(&mut self) -> io::Result<()> {
			Ok(())
		}
	}
	let mut connection = Connection {
		response: io::Cursor::new(b"HTTP/1.1 204 No Content\r\n\r\n"),
		..Default::default()
	};
	let request = TlsAuditRequest {
		path: "/checkout".into(),
		id: "742168e9-07a6-4316-8c6c-2c9ad6258417".into(),
	};
	assert_eq!(headers(&mut connection, "audit.test", Some(&request)), Some((204, false, None)));
	let sent = String::from_utf8(connection.written).unwrap();
	assert!(sent.starts_with("GET /checkout HTTP/1.1\r\nHost: audit.test\r\n"));
	assert!(sent.contains(&format!("X-Xcsh-Tls-Probe-Id: {}\r\n", request.id)));
}

fn certificate(
	name: &str,
	serial: u32,
	issuer: Option<(&X509, &PKey<Private>)>,
	ca: bool,
	expired: bool,
	client_only: bool,
) -> (X509, PKey<Private>) {
	let key = PKey::from_rsa(Rsa::generate(2048).unwrap()).unwrap();
	let mut cert = X509::builder().unwrap();
	let mut dn = X509NameBuilder::new().unwrap();
	dn.append_entry_by_text("CN", name).unwrap();
	let dn = dn.build();
	cert.set_version(2).unwrap();
	let serial = Asn1Integer::from_bn(&openssl::bn::BigNum::from_u32(serial).unwrap()).unwrap();
	cert.set_serial_number(&serial).unwrap();
	cert.set_subject_name(&dn).unwrap();
	cert
		.set_issuer_name(issuer.map_or_else(|| dn.as_ref(), |(issuer, _)| issuer.subject_name()))
		.unwrap();
	cert.set_pubkey(&key).unwrap();
	let now = 1_700_000_000;
	cert
		.set_not_before(&Asn1Time::from_unix(now).unwrap())
		.unwrap();
	cert
		.set_not_after(
			&if expired {
				Asn1Time::from_unix(now + 3600)
			} else {
				Asn1Time::days_from_now(3)
			}
			.unwrap(),
		)
		.unwrap();
	if ca {
		cert
			.append_extension(BasicConstraints::new().critical().ca().build().unwrap())
			.unwrap();
		cert
			.append_extension(KeyUsage::new().critical().key_cert_sign().build().unwrap())
			.unwrap();
	} else {
		let san = SubjectAlternativeName::new()
			.dns("audit.test")
			.build(&cert.x509v3_context(None, None))
			.unwrap();
		cert.append_extension(san).unwrap();
		let mut usage = ExtendedKeyUsage::new();
		if client_only {
			usage.client_auth();
		} else {
			usage.server_auth();
		}
		cert.append_extension(usage.build().unwrap()).unwrap();
	}
	cert
		.sign(issuer.map_or(&key, |(_, key)| key), MessageDigest::sha256())
		.unwrap();
	(cert.build(), key)
}

struct Fixture {
	root: X509,
	intermediate: X509,
	leaf: X509,
	key: PKey<Private>,
}

impl Fixture {
	fn new(expired: bool, client_only: bool) -> Self {
		let (root, root_key) = certificate("fixture root", 1, None, true, false, false);
		let (intermediate, intermediate_key) =
			certificate("fixture intermediate", 2, Some((&root, &root_key)), true, false, false);
		let (leaf, key) = certificate(
			"audit.test",
			3,
			Some((&intermediate, &intermediate_key)),
			false,
			expired,
			client_only,
		);
		Self { root, intermediate, leaf, key }
	}

	fn server(
		&self,
		groups: &str,
		chain: bool,
		mtls: SslVerifyMode,
		staple: bool,
	) -> openssl::ssl::SslAcceptorBuilder {
		let mut server = SslAcceptor::mozilla_intermediate_v5(SslMethod::tls_server()).unwrap();
		server.set_certificate(&self.leaf).unwrap();
		server.set_private_key(&self.key).unwrap();
		server.set_groups_list(groups).unwrap();
		server.set_verify(mtls);
		if chain {
			server
				.add_extra_chain_cert(self.intermediate.clone())
				.unwrap();
		}
		if staple {
			server
				.set_status_callback(|ssl| {
					let response =
						OcspResponse::create(openssl::ocsp::OcspResponseStatus::TRY_LATER, None)?;
					ssl.set_ocsp_status(&response.to_der()?)?;
					Ok(true)
				})
				.unwrap();
		}
		server
	}
}

fn round_trip(
	server: SslAcceptor,
	host: &str,
	anchors: &[X509],
	offer: Offer,
	http: bool,
) -> (TlsAuditHandshake, Option<TlsAuditCertificate>, Option<TlsAuditHeaders>) {
	let listener = TcpListener::bind("127.0.0.1:0").unwrap();
	let address = listener.local_addr().unwrap();
	let complete = thread::spawn(move || {
		let (socket, _) = listener.accept().unwrap();
		socket.set_read_timeout(Some(HANDSHAKE_LIMIT)).unwrap();
		socket.set_write_timeout(Some(HANDSHAKE_LIMIT)).unwrap();
		if let Ok(mut stream) = server.accept(socket) {
			let mut request = [0; 1024];
			if http && stream.read(&mut request).is_ok_and(|count| count > 0) {
				stream
					.write_all(
						b"HTTP/1.1 204 No Content\r\nStrict-Transport-Security: max-age=86400\r\n\r\n",
					)
					.unwrap();
			} else {
				let _ = stream.shutdown();
			}
		}
	});
	let cancel = CancelToken::default();
	let target = Target {
		address,
		host,
		authority_host: host.to_owned(),
		cancel: &cancel,
		deadline: Instant::now() + ADDRESS_LIMIT,
		anchors,
		request: None,
		check_redirect: false,
		tcp_only: false,
		inventory_https: false,
	};
	let result = probe(&target, offer, true, http);
	complete.join().unwrap();
	result
}

#[test]
fn observes_hybrid_negotiation_and_verifies_full_chain_and_headers() {
	let fixture = Fixture::new(false, false);
	for group in ["X25519MLKEM768", "SecP256r1MLKEM768", "SecP384r1MLKEM1024"] {
		let server = fixture.server(group, true, SslVerifyMode::NONE, true);
		let offer = Offer { groups: Some(group), ..TLS13 };
		let (observed, chain, headers) =
			round_trip(server.build(), "audit.test", std::slice::from_ref(&fixture.root), offer, true);
		assert_eq!(observed.status, "negotiated");
		assert_eq!(observed.group.as_deref(), Some(group));
		assert_eq!(observed.client_certificate, "anonymous accepted");
		let chain = chain.unwrap();
		assert_eq!(chain.validation, "verified");
		assert!(
			chain.chain_ordered && chain.hostname_matches && chain.time_valid && chain.server_purpose
		);
		assert_eq!(chain.served.len(), 2);
		assert_eq!(chain.verified.len(), 3);
		assert!(chain.ocsp.contains("responder status 3"));
		assert!(headers.unwrap().hsts);
	}
}

#[test]
fn measures_missing_intermediate_and_hostname_mismatch_independently() {
	let fixture = Fixture::new(false, false);
	let server = fixture.server("X25519", false, SslVerifyMode::NONE, false);
	let (observed, chain, headers) = round_trip(
		server.build(),
		"different.test",
		std::slice::from_ref(&fixture.root),
		MODERN,
		true,
	);
	assert!(
		observed
			.group
			.as_deref()
			.is_some_and(|name| name.eq_ignore_ascii_case("X25519")),
		"{:?}",
		observed.group
	);
	let chain = chain.unwrap();
	assert!(!chain.trusted && !chain.hostname_matches);
	assert_eq!(chain.served.len(), 1);
	assert!(chain.verified.is_empty());
	assert_eq!(headers.unwrap().status, "server authentication unavailable");

	let server = fixture.server("X25519", true, SslVerifyMode::NONE, false);
	let (_, chain, _) = round_trip(server.build(), "audit.test", &[], MODERN, false);
	let chain = chain.unwrap();
	assert!(!chain.trusted && chain.hostname_matches && chain.time_valid);
	assert_eq!(chain.served.len(), 2);
}

#[test]
fn evaluates_expiry_and_server_purpose_separately_from_trust() {
	let fixture = Fixture::new(true, true);
	let server = fixture.server("X25519", true, SslVerifyMode::NONE, false);
	let (_, chain, headers) =
		round_trip(server.build(), "audit.test", std::slice::from_ref(&fixture.root), MODERN, true);
	let chain = chain.unwrap();
	assert!(chain.trusted && chain.hostname_matches);
	assert!(!chain.time_valid && !chain.server_purpose);
	assert_eq!(headers.unwrap().status, "server authentication unavailable");
}

#[test]
fn distinguishes_optional_and_required_client_certificates() {
	let fixture = Fixture::new(false, false);
	for required in [false, true] {
		let mode = if required {
			SslVerifyMode::PEER | SslVerifyMode::FAIL_IF_NO_PEER_CERT
		} else {
			SslVerifyMode::PEER
		};
		let server = fixture.server("X25519", true, mode, false);
		let (observed, _, _) = round_trip(
			server.build(),
			"audit.test",
			std::slice::from_ref(&fixture.root),
			MODERN,
			!required,
		);
		assert!(observed.certificate_requested);
		assert_eq!(
			observed.client_certificate,
			if required {
				"required"
			} else {
				"anonymous accepted"
			}
		);
	}
}

#[test]
fn observes_legacy_cipher_only_in_explicit_legacy_offer() {
	let fixture = Fixture::new(false, false);
	let mut server = fixture.server("P-256", true, SslVerifyMode::NONE, false);
	server.clear_options(SslOptions::NO_TLSV1);
	server
		.set_min_proto_version(Some(SslVersion::TLS1))
		.unwrap();
	server
		.set_max_proto_version(Some(SslVersion::TLS1))
		.unwrap();
	server.set_security_level(0);
	server.set_cipher_list("AES128-SHA").unwrap();
	let offer = Offer {
		name: "TLS 1.0",
		version: Some(SslVersion::TLS1),
		cipher: Some("AES128-SHA"),
		groups: None,
	};
	let (observed, _, _) = round_trip(server.build(), "audit.test", &[], offer, false);
	assert_eq!(observed.protocol.as_deref(), Some("TLSv1"));
	assert_eq!(observed.cipher.as_deref(), Some("TLS_RSA_WITH_AES_128_CBC_SHA"));
}

#[test]
fn times_out_a_stalled_peer_and_a_cancelled_socket() {
	let listener = TcpListener::bind("127.0.0.1:0").unwrap();
	let address = listener.local_addr().unwrap();
	let cancel = CancelToken::default();
	let target = Target {
		address,
		host: "audit.test",
		authority_host: "audit.test".to_owned(),
		cancel: &cancel,
		deadline: Instant::now() + IO_INTERVAL,
		anchors: &[],
		request: None,
		check_redirect: false,
		tcp_only: false,
		inventory_https: false,
	};
	let (observed, _, _) = probe(&target, MODERN, false, false);
	assert_eq!(observed.status, "timeout");

	let cancel = CancelToken::new(Some(0), None);
	let deadline = Instant::now() + HANDSHAKE_LIMIT;
	let error = TimedSocket::connect(address, &cancel, deadline)
		.err()
		.unwrap();
	assert_eq!(error.kind(), io::ErrorKind::TimedOut);
}

#[test]
fn inventory_uses_the_same_verified_exchange_and_never_sends_http_over_tcp() {
	let fixture = Fixture::new(false, false);
	for https in [true, false] {
		let listener = TcpListener::bind("127.0.0.1:0").unwrap();
		let address = listener.local_addr().unwrap();
		let server = fixture
			.server("X25519MLKEM768", true, SslVerifyMode::NONE, false)
			.build();
		let complete = thread::spawn(move || {
			for attempt in 0..if https { 2 } else { 1 } {
				let (socket, _) = listener.accept().unwrap();
				socket.set_read_timeout(Some(HANDSHAKE_LIMIT)).unwrap();
				let mut stream = server.accept(socket).unwrap();
				assert_eq!(
					stream.ssl().servername(openssl::ssl::NameType::HOST_NAME),
					Some("audit.test")
				);
				let mut buffer = [0; 1024];
				if https {
					let mut request = Vec::new();
					while !request.ends_with(b"\r\n\r\n") {
						let count = stream.read(&mut buffer).unwrap();
						assert!(count > 0 && request.len() + count <= 1024);
						request.extend_from_slice(&buffer[..count]);
					}
					let text = std::str::from_utf8(&request).unwrap();
					assert!(text.starts_with("HEAD / HTTP/1.1\r\n"));
					assert!(text.contains(&format!("Host: audit.test:{}\r\n", address.port())));
					if attempt == 0 {
						let _ = stream.shutdown();
						continue;
					}
					thread::sleep(HANDSHAKE_LIMIT + Duration::from_millis(100));
					stream
						.write_all(b"HTTP/1.1 204 No Content\r\n\r\n")
						.unwrap();
				} else {
					assert!(!stream.read(&mut buffer).is_ok_and(|count| count > 0));
				}
			}
		});
		let cancel = CancelToken::default();
		let target = Target {
			address,
			host: "audit.test",
			authority_host: "audit.test".into(),
			cancel: &cancel,
			deadline: Instant::now() + ADDRESS_LIMIT,
			anchors: std::slice::from_ref(&fixture.root),
			request: None,
			check_redirect: false,
			tcp_only: !https,
			inventory_https: https,
		};
		let mut report = TlsAddressAudit {
			address: address.ip().to_string(),
			sni: Some("audit.test".into()),
			client: openssl::version::version().into(),
			handshakes: Vec::new(),
			certificate: None,
			headers: None,
			request: None,
		};
		verify_listener(&target, &mut report, https).unwrap();
		complete.join().unwrap();
		assert_eq!(report.handshakes.len(), if https { 2 } else { 1 });
		if https {
			assert_eq!(report.handshakes[0].certificate_validation.as_deref(), Some("verified"));
			assert_eq!(report.handshakes[0].https_status, None);
		}
		let row = report.handshakes.last().unwrap();
		assert_eq!(row.protocol.as_deref(), Some("TLSv1.3"));
		assert_eq!(row.group.as_deref(), Some("X25519MLKEM768"));
		assert_eq!(row.certificate_validation.as_deref(), Some("verified"));
		assert_eq!(row.https_status, https.then_some(204));
	}
}
