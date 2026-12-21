//! Bounded client handshakes against one already resolved socket address.

use std::{
	ffi::{CStr, c_char},
	fmt::Write as _,
	io::{self, Read, Write},
	net::{IpAddr, SocketAddr, TcpStream},
	time::{Duration, Instant},
};

use foreign_types::ForeignTypeRef;
use napi::{Error, bindgen_prelude::Unknown};
use napi_derive::napi;
use openssl::{
	asn1::Asn1Time,
	hash::MessageDigest,
	ocsp::OcspResponse,
	ssl::{
		HandshakeError, Ssl, SslContextBuilder, SslMethod, SslOptions, SslStream, SslVerifyMode,
		SslVersion, StatusType,
	},
	stack::Stack,
	x509::{
		X509, X509PurposeId, X509Ref, X509StoreContext,
		store::X509StoreBuilder,
		verify::{X509VerifyFlags, X509VerifyParam},
	},
};

use crate::task::{self, CancelToken};

const ADDRESS_LIMIT: Duration = Duration::from_secs(13);
const HANDSHAKE_LIMIT: Duration = Duration::from_millis(1600);
const INVENTORY_HTTPS_LIMIT: Duration = Duration::from_secs(4);
const IO_INTERVAL: Duration = Duration::from_millis(100);
const ALERT_WAIT: Duration = Duration::from_millis(250);
const MAX_HEADER_BYTES: usize = 16 * 1024;
const MAX_CHAIN: usize = 16;
const ALERT_CERTIFICATE_REQUIRED: u8 = 116;
const TRUST_BUNDLE: &str = "Runtime bundled Mozilla CA roots";

#[derive(Default)]
#[repr(C)]
struct Messages {
	certificate_requested: u8,
	fatal_alert: u8,
}

unsafe extern "C" {
	fn xcsh_tls_observe_messages(ssl: *mut openssl_sys::SSL, messages: *mut Messages);
	fn xcsh_tls_limit_chain(ctx: *mut openssl_sys::SSL_CTX);
	fn xcsh_tls_server_purpose(cert: *mut openssl_sys::X509) -> std::ffi::c_int;
	fn xcsh_tls_negotiated_group(ssl: *mut openssl_sys::SSL) -> *const c_char;
}

#[napi(object)]
pub struct TlsAuditAddressOptions {
	pub address: String,
	pub host: String,
	pub port: u16,
	pub headers: bool,
	pub verify_https: Option<bool>,
	pub listener_protocol: Option<String>,
	pub trust_pem: String,
	pub request: Option<TlsAuditRequest>,
}

#[napi(object)]
pub struct TlsAuditRequest {
	pub path: String,
	pub id: String,
}

impl TlsAuditRequest {
	fn valid(&self) -> bool {
		let valid_path = self.path.starts_with('/')
			&& !self.path.starts_with("//")
			&& self.path.len() <= 256
			&& self.path.bytes().all(|byte| {
				byte.is_ascii_alphanumeric() || matches!(byte, b'/' | b'_' | b'.' | b'-' | b'~')
			});
		let valid_id = self.id.len() == 36
			&& self.id.bytes().enumerate().all(|(index, byte)| {
				if matches!(index, 8 | 13 | 18 | 23) {
					byte == b'-'
				} else {
					byte.is_ascii_hexdigit()
				}
			});
		valid_path && valid_id
	}
}

#[napi(object)]
pub struct TlsAddressAudit {
	pub address: String,
	pub sni: Option<String>,
	pub client: String,
	pub handshakes: Vec<TlsAuditHandshake>,
	pub certificate: Option<TlsAuditCertificate>,
	pub headers: Option<TlsAuditHeaders>,
	pub request: Option<TlsAuditHeaders>,
}

#[napi(object)]
pub struct TlsAuditHandshake {
	pub offer: String,
	pub status: String,
	pub protocol: Option<String>,
	pub cipher: Option<String>,
	pub group: Option<String>,
	pub alpn: Option<String>,
	pub client_certificate: String,
	pub certificate_requested: bool,
	pub alert: Option<u8>,
	pub certificate_validation: Option<String>,
	pub https_status: Option<u16>,
}

#[napi(object)]
pub struct TlsAuditCertificate {
	pub trust_bundle: String,
	pub served: Vec<TlsAuditCertificateEntry>,
	pub verified: Vec<TlsAuditCertificateEntry>,
	pub validation: String,
	pub trusted: bool,
	pub hostname_matches: bool,
	pub time_valid: bool,
	pub server_purpose: bool,
	pub ocsp: String,
	pub chain_truncated: bool,
	pub chain_ordered: bool,
}

#[napi(object)]
pub struct TlsAuditCertificateEntry {
	pub sha256: String,
	pub public_key: String,
	pub signature: String,
	pub not_before: String,
	pub not_after: String,
}

#[napi(object)]
pub struct TlsAuditHeaders {
	pub status: String,
	pub https_status: Option<u16>,
	pub hsts: bool,
	pub redirect: String,
}

struct TimedSocket<'a> {
	socket: TcpStream,
	cancel: &'a CancelToken,
	deadline: Instant,
}

impl<'a> TimedSocket<'a> {
	fn connect(address: SocketAddr, cancel: &'a CancelToken, deadline: Instant) -> io::Result<Self> {
		let remaining = deadline.saturating_duration_since(Instant::now());
		if cancel.heartbeat().is_err() || remaining.is_zero() {
			return Err(io::ErrorKind::TimedOut.into());
		}
		let socket = TcpStream::connect_timeout(&address, remaining)?;
		socket.set_read_timeout(Some(IO_INTERVAL))?;
		socket.set_write_timeout(Some(IO_INTERVAL))?;
		Ok(Self { socket, cancel, deadline })
	}

	fn attempt<T>(
		&mut self,
		mut action: impl FnMut(&mut TcpStream) -> io::Result<T>,
	) -> io::Result<T> {
		loop {
			if self.cancel.heartbeat().is_err() || Instant::now() >= self.deadline {
				return Err(io::ErrorKind::TimedOut.into());
			}
			match action(&mut self.socket) {
				Err(error)
					if matches!(error.kind(), io::ErrorKind::WouldBlock | io::ErrorKind::TimedOut) => {},
				result => return result,
			}
		}
	}
}

impl Read for TimedSocket<'_> {
	fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
		self.attempt(|stream| stream.read(buf))
	}
}

impl Write for TimedSocket<'_> {
	fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
		self.attempt(|stream| stream.write(buf))
	}

	fn flush(&mut self) -> io::Result<()> {
		Ok(())
	}
}

#[derive(Clone, Copy)]
struct Offer {
	name: &'static str,
	version: Option<SslVersion>,
	groups: Option<&'static str>,
	cipher: Option<&'static str>,
}

const MODERN: Offer = Offer {
	name: "Modern",
	version: None,
	groups: Some("*X25519MLKEM768:*X25519:P-256"),
	cipher: None,
};
const TLS13: Offer =
	Offer { name: "TLS 1.3", version: Some(SslVersion::TLS1_3), groups: None, cipher: None };
const TLS12: Offer =
	Offer { name: "TLS 1.2", version: Some(SslVersion::TLS1_2), groups: None, cipher: None };
const HYBRID_OFFERS: [Offer; 3] = [
	Offer { name: "X25519MLKEM768", groups: Some("X25519MLKEM768"), ..TLS13 },
	Offer { name: "SecP256r1MLKEM768", groups: Some("SecP256r1MLKEM768"), ..TLS13 },
	Offer { name: "SecP384r1MLKEM1024", groups: Some("SecP384r1MLKEM1024"), ..TLS13 },
];
const OFFERS: &[Offer] = &[
	MODERN,
	Offer { name: "Classical fallback", groups: Some("*X25519:P-256:P-384"), ..TLS13 },
	HYBRID_OFFERS[0],
	HYBRID_OFFERS[1],
	HYBRID_OFFERS[2],
	TLS13,
	TLS12,
	Offer { name: "TLS 1.1", version: Some(SslVersion::TLS1_1), ..TLS12 },
	Offer { name: "TLS 1.0", version: Some(SslVersion::TLS1), ..TLS12 },
];

const TLS13_CIPHERS: &[&str] = &[
	"TLS_AES_128_GCM_SHA256",
	"TLS_AES_256_GCM_SHA384",
	"TLS_CHACHA20_POLY1305_SHA256",
	"TLS_AES_128_CCM_SHA256",
	"TLS_AES_128_CCM_8_SHA256",
];
const TLS12_CIPHERS: &[&str] = &[
	"ECDHE-RSA-AES128-GCM-SHA256",
	"ECDHE-RSA-AES256-GCM-SHA384",
	"ECDHE-ECDSA-AES128-GCM-SHA256",
	"ECDHE-ECDSA-AES256-GCM-SHA384",
	"ECDHE-RSA-CHACHA20-POLY1305",
	"ECDHE-ECDSA-CHACHA20-POLY1305",
	"ECDHE-RSA-AES128-SHA",
	"ECDHE-ECDSA-AES128-SHA",
	"AES128-GCM-SHA256",
	"AES128-SHA",
	"AES256-SHA",
	"DES-CBC3-SHA",
	"RC4-SHA",
	"NULL-SHA",
];

fn offer_ssl(
	offer: Offer,
	host: &str,
	http: bool,
	tcp_only: bool,
) -> std::result::Result<Ssl, openssl::error::ErrorStack> {
	let mut ctx = SslContextBuilder::new(SslMethod::tls_client())?;
	ctx.set_verify(SslVerifyMode::NONE);
	ctx.set_options(
		SslOptions::NO_COMPRESSION | SslOptions::NO_TICKET | SslOptions::NO_RENEGOTIATION,
	);
	ctx.set_min_proto_version(Some(offer.version.unwrap_or(SslVersion::TLS1_2)))?;
	ctx.set_max_proto_version(offer.version)?;
	// SAFETY: The context pointer is valid for the lifetime of the context builder.
	unsafe { xcsh_tls_limit_chain(ctx.as_ptr()) };
	if offer
		.version
		.is_some_and(|version| version != SslVersion::TLS1_3)
	{
		ctx.set_security_level(0);
		ctx.set_cipher_list(offer.cipher.unwrap_or("ALL:eNULL"))?;
	} else if let Some(cipher) = offer.cipher {
		ctx.set_ciphersuites(cipher)?;
	}
	if let Some(groups) = offer.groups {
		ctx.set_groups_list(groups)?;
	}
	if !tcp_only {
		ctx.set_alpn_protos(if http {
			b"\x08http/1.1"
		} else {
			b"\x02h2\x08http/1.1"
		})?;
	}
	let mut ssl = Ssl::new(&ctx.build())?;
	if host.parse::<IpAddr>().is_err() {
		ssl.set_hostname(host)?;
	}
	ssl.set_status_type(StatusType::OCSP)?;
	Ok(ssl)
}

fn row(offer: &str, status: &str) -> TlsAuditHandshake {
	TlsAuditHandshake {
		offer: offer.to_owned(),
		status: status.to_owned(),
		protocol: None,
		cipher: None,
		group: None,
		alpn: None,
		client_certificate: "unknown".to_owned(),
		certificate_requested: false,
		alert: None,
		certificate_validation: None,
		https_status: None,
	}
}

fn observe(offer: Offer, stream: &SslStream<TimedSocket<'_>>) -> TlsAuditHandshake {
	let mut result = row(offer.name, "negotiated");
	let ssl = stream.ssl();
	result.protocol = Some(ssl.version_str().to_owned());
	result.cipher = ssl.current_cipher().map(|cipher| {
		cipher
			.standard_name()
			.unwrap_or_else(|| cipher.name())
			.to_owned()
	});
	if let Some(alpn) = ssl.selected_alpn_protocol() {
		// The client only offers these two protocol identifiers.
		result.alpn = std::str::from_utf8(alpn)
			.ok()
			.filter(|p| ["h2", "http/1.1"].contains(p))
			.map(str::to_owned);
	}
	// SAFETY: The SSL pointer remains valid and the group name is owned by OpenSSL.
	let group = unsafe { xcsh_tls_negotiated_group(ssl.as_ptr()) };
	if !group.is_null() {
		// SAFETY: OpenSSL returns a NUL-terminated group name.
		result.group = Some(
			unsafe { CStr::from_ptr(group) }
				.to_string_lossy()
				.into_owned(),
		);
	}
	result
}

fn set_messages(result: &mut TlsAuditHandshake, messages: &Messages, anonymous: bool) {
	result.alert = (messages.fatal_alert != 0).then_some(messages.fatal_alert);
	result.certificate_requested = messages.certificate_requested != 0;
	let client_certificate = if messages.fatal_alert == ALERT_CERTIFICATE_REQUIRED {
		"required"
	} else if anonymous {
		"anonymous accepted"
	} else if messages.certificate_requested != 0 {
		"requested"
	} else if result.status == "negotiated" {
		"not requested during handshake"
	} else {
		"unknown"
	};
	client_certificate.clone_into(&mut result.client_certificate);
}

fn summary(cert: &X509Ref) -> Option<TlsAuditCertificateEntry> {
	let fingerprint = cert.digest(MessageDigest::sha256()).ok()?;
	let mut sha256 = String::with_capacity(fingerprint.len() * 2);
	for byte in fingerprint.as_ref() {
		let _ = write!(sha256, "{byte:02x}");
	}
	let public_key = cert.public_key().ok().map_or_else(
		|| "Unknown".to_owned(),
		|key| {
			let algorithm = openssl::nid::Nid::from_raw(key.id().as_raw())
				.short_name()
				.unwrap_or("Unknown");
			format!("{algorithm} ({} bits)", key.bits())
		},
	);
	Some(TlsAuditCertificateEntry {
		sha256,
		public_key,
		signature: cert
			.signature_algorithm()
			.object()
			.nid()
			.short_name()
			.unwrap_or("Unknown")
			.to_owned(),
		not_before: cert.not_before().to_string(),
		not_after: cert.not_after().to_string(),
	})
}

fn identity_matches(leaf: &X509Ref, host: &str) -> bool {
	// SAFETY: The certificate and byte slice are valid for this call. The optional output is null.
	unsafe {
		if host.parse::<IpAddr>().is_ok() {
			let Ok(ip) = std::ffi::CString::new(host) else {
				return false;
			};
			openssl_sys::X509_check_ip_asc(leaf.as_ptr(), ip.as_ptr(), 0) == 1
		} else {
			openssl_sys::X509_check_host(
				leaf.as_ptr(),
				host.as_ptr().cast(),
				host.len(),
				openssl_sys::X509_CHECK_FLAG_NEVER_CHECK_SUBJECT
					| openssl_sys::X509_CHECK_FLAG_NO_PARTIAL_WILDCARDS,
				std::ptr::null_mut(),
			) == 1
		}
	}
}

fn verify_chain(
	anchors: &[X509],
	leaf: &X509Ref,
	chain: &openssl::stack::StackRef<X509>,
	purpose: X509PurposeId,
	check_time: bool,
) -> std::result::Result<(bool, String, Vec<TlsAuditCertificateEntry>), openssl::error::ErrorStack>
{
	let mut store = X509StoreBuilder::new()?;
	for root in anchors {
		store.add_cert(root.clone())?;
	}
	if purpose == X509PurposeId::SSL_SERVER {
		let mut params = X509VerifyParam::new()?;
		params.set_auth_level(2);
		store.set_param(&params)?;
	}
	store.set_purpose(purpose)?;
	if !check_time {
		store.set_flags(X509VerifyFlags::NO_CHECK_TIME)?;
	}
	let mut context = X509StoreContext::new()?;
	context.init(&store.build(), leaf, chain, |context| {
		let valid = context.verify_cert()?;
		let status = context.error().error_string().to_owned();
		let verified = if valid {
			context
				.chain()
				.into_iter()
				.flatten()
				.take(MAX_CHAIN)
				.filter_map(summary)
				.collect()
		} else {
			Vec::new()
		};
		Ok((valid, status, verified))
	})
}

fn inspect_certificate(
	ssl: &openssl::ssl::SslRef,
	host: &str,
	anchors: &[X509],
) -> Option<TlsAuditCertificate> {
	let leaf = ssl.peer_certificate()?;
	let peer_chain = ssl.peer_cert_chain();
	let mut intermediates = Stack::new().ok()?;
	if let Some(peer_chain) = peer_chain {
		for peer in peer_chain.iter().skip(1).take(MAX_CHAIN - 1) {
			intermediates.push(peer.to_owned()).ok()?;
		}
	}
	let chain_truncated = peer_chain.is_some_and(|chain| chain.len() > MAX_CHAIN);
	let chain_ordered = std::iter::once(leaf.as_ref())
		.chain(intermediates.iter())
		.zip(intermediates.iter())
		.all(|(child, issuer)| issuer.issued(child) == openssl::x509::X509VerifyResult::OK);
	let served = std::iter::once(leaf.as_ref())
		.chain(intermediates.iter())
		.filter_map(summary)
		.collect();
	let (trusted, trust_status, verified) =
		verify_chain(anchors, &leaf, &intermediates, X509PurposeId::ANY, false).ok()?;
	let (valid_path, validation, _) =
		verify_chain(anchors, &leaf, &intermediates, X509PurposeId::SSL_SERVER, true).ok()?;
	let now = Asn1Time::days_from_now(0).ok()?;
	let time_valid = std::iter::once(leaf.as_ref())
		.chain(intermediates.iter())
		.all(|cert| cert.not_before() <= now.as_ref() && cert.not_after() >= now.as_ref());
	// SAFETY: OpenSSL evaluates the leaf's key usage/EKU for an SSL server.
	let server_purpose = unsafe { xcsh_tls_server_purpose(leaf.as_ptr()) } == 1;
	let hostname_matches = identity_matches(&leaf, host);
	let ocsp = match ssl.ocsp_status() {
		None => "not stapled".to_owned(),
		Some(der) => match OcspResponse::from_der(der) {
			Ok(staple) => format!(
				"stapled · responder status {} (signature and freshness unverified)",
				staple.status().as_raw()
			),
			Err(_) => "stapled · invalid encoding".to_owned(),
		},
	};
	let validation = if !trusted {
		trust_status
	} else if !valid_path {
		validation
	} else if !hostname_matches {
		"hostname mismatch".to_owned()
	} else {
		"verified".to_owned()
	};
	Some(TlsAuditCertificate {
		trust_bundle: TRUST_BUNDLE.to_owned(),
		served,
		verified,
		validation,
		trusted,
		hostname_matches,
		time_valid,
		server_purpose,
		ocsp,
		chain_truncated,
		chain_ordered,
	})
}

fn headers(
	stream: &mut (impl Read + Write),
	authority: &str,
	request: Option<&TlsAuditRequest>,
) -> Option<(u16, bool, Option<String>)> {
	if let Some(request) = request {
		write!(
			stream,
			"GET {} HTTP/1.1\r\nHost: {authority}\r\nX-Xcsh-Tls-Probe-Id: {}\r\nCache-Control: no-cache\r\nConnection: close\r\n\r\n",
			request.path, request.id
		)
		.ok()?;
	} else {
		write!(stream, "HEAD / HTTP/1.1\r\nHost: {authority}\r\nConnection: close\r\n\r\n").ok()?;
	}
	let mut response = Vec::new();
	let mut bytes = [0; 1024];
	let end = loop {
		let count = stream.read(&mut bytes).ok()?;
		if count == 0 {
			return None;
		}
		response.extend_from_slice(&bytes[..count]);
		if let Some(index) = response.windows(4).position(|value| value == b"\r\n\r\n") {
			break index;
		}
		if response.len() >= MAX_HEADER_BYTES {
			return None;
		}
	};
	let response = std::str::from_utf8(
		response
			.get(..end)
			.filter(|header| header.len() <= MAX_HEADER_BYTES)?,
	)
	.ok()?;
	let mut lines = response.split("\r\n");
	let mut status_line = lines.next()?.split_ascii_whitespace();
	if !matches!(status_line.next(), Some("HTTP/1.0" | "HTTP/1.1")) {
		return None;
	}
	let status = status_line
		.next()?
		.parse::<u16>()
		.ok()
		.filter(|status| (200..600).contains(status))?;
	let mut hsts = false;
	let mut location = None;
	for (key, value) in lines.filter_map(|line| line.split_once(':')) {
		if key.eq_ignore_ascii_case("strict-transport-security") {
			hsts |= value
				.split(';')
				.filter_map(|directive| directive.split_once('='))
				.any(|(key, value)| {
					key.trim().eq_ignore_ascii_case("max-age")
						&& value
							.trim()
							.trim_matches('"')
							.parse::<u64>()
							.is_ok_and(|age| age > 0)
				});
		}
		if key.eq_ignore_ascii_case("location") && location.is_none() && value.len() <= 1024 {
			location = Some(value.trim().to_owned());
		}
	}
	Some((status, hsts, location))
}

fn check_headers(
	stream: &mut SslStream<TimedSocket<'_>>,
	target: &Target<'_>,
	certificate: Option<&TlsAuditCertificate>,
	request: Option<&TlsAuditRequest>,
) -> TlsAuditHeaders {
	let mut result = TlsAuditHeaders {
		status: "unavailable".to_owned(),
		https_status: None,
		hsts: false,
		redirect: "not tested".to_owned(),
	};
	if !certificate
		.is_some_and(|cert| cert.validation == "verified" && cert.time_valid && !cert.chain_truncated)
	{
		"server authentication unavailable".clone_into(&mut result.status);
		return result;
	}
	let authority = if target.address.port() == 443 {
		target.authority_host.clone()
	} else {
		format!("{}:{}", target.authority_host, target.address.port())
	};
	let Some((status, hsts, _)) = headers(stream, &authority, request) else {
		return result;
	};
	"observed".clone_into(&mut result.status);
	result.https_status = Some(status);
	result.hsts = hsts;
	if target.address.port() == 443 && request.is_none() && target.check_redirect {
		let deadline = target.deadline.min(Instant::now() + HANDSHAKE_LIMIT);
		let address = SocketAddr::new(target.address.ip(), 80);
		TimedSocket::connect(address, target.cancel, deadline)
			.ok()
			.and_then(|mut socket| headers(&mut socket, &authority, None))
			.map_or("HTTP response unavailable", |(status, _, location)| {
				if !matches!(status, 301 | 302 | 303 | 307 | 308) {
					return "redirect absent";
				}
				let Some(location) = location else {
					return "destination unavailable";
				};
				let Some(https) = location
					.get(..8)
					.filter(|prefix| prefix.eq_ignore_ascii_case("https://"))
				else {
					return "HTTPS redirect absent";
				};
				let host = location[https.len()..]
					.split(['/', '?', '#'])
					.next()
					.unwrap_or_default();
				if host.eq_ignore_ascii_case(&authority)
					|| host.eq_ignore_ascii_case(&format!("{authority}:443"))
				{
					"same-host HTTPS redirect"
				} else {
					"different destination"
				}
			})
			.clone_into(&mut result.redirect);
	}
	result
}

struct Target<'a> {
	address: SocketAddr,
	host: &'a str,
	authority_host: String,
	cancel: &'a CancelToken,
	deadline: Instant,
	anchors: &'a [X509],
	request: Option<&'a TlsAuditRequest>,
	check_redirect: bool,
	tcp_only: bool,
	inventory_https: bool,
}

fn probe(
	target: &Target<'_>,
	offer: Offer,
	inspect: bool,
	http: bool,
) -> (TlsAuditHandshake, Option<TlsAuditCertificate>, Option<TlsAuditHeaders>) {
	let deadline = target.deadline.min(Instant::now() + HANDSHAKE_LIMIT);
	if deadline <= Instant::now() {
		return (row(offer.name, "budget exhausted"), None, None);
	}
	let Ok(mut ssl) = offer_ssl(offer, target.host, http, target.tcp_only) else {
		return (row(offer.name, "client unsupported"), None, None);
	};
	let mut messages = Messages::default();
	// SAFETY: The synchronous SSL stream and callback are dropped before messages goes out of scope.
	unsafe {
		xcsh_tls_observe_messages(ssl.as_ptr(), &raw mut messages);
	}
	let socket = match TimedSocket::connect(target.address, target.cancel, deadline) {
		Ok(socket) => socket,
		Err(error) => {
			let status = if error.kind() == io::ErrorKind::TimedOut {
				"timeout"
			} else {
				"connection failed"
			};
			return (row(offer.name, status), None, None);
		},
	};
	ssl.set_connect_state();
	match ssl.connect(socket) {
		Ok(mut stream) => {
			let mut result = observe(offer, &stream);
			let certificate = if inspect {
				inspect_certificate(stream.ssl(), target.host, target.anchors)
			} else {
				None
			};
			let http_result = if http {
				if target.inventory_https {
					stream.get_mut().deadline =
						target.deadline.min(Instant::now() + INVENTORY_HTTPS_LIMIT);
				}
				Some(check_headers(&mut stream, target, certificate.as_ref(), target.request))
			} else {
				if (inspect || offer.name == TLS13.name)
					&& messages.certificate_requested != 0
					&& result.protocol.as_deref() == Some("TLSv1.3")
				{
					stream.get_mut().deadline = deadline.min(Instant::now() + ALERT_WAIT);
					let _ = stream.ssl_peek(&mut [0; 1]);
				}
				None
			};
			drop(stream);
			if messages.fatal_alert == ALERT_CERTIFICATE_REQUIRED {
				"rejected".clone_into(&mut result.status);
			}
			let anonymous = http_result
				.as_ref()
				.is_some_and(|header| header.https_status.is_some())
				|| (result
					.protocol
					.as_deref()
					.is_some_and(|version| version != "TLSv1.3")
					&& messages.fatal_alert == 0);
			set_messages(&mut result, &messages, anonymous);
			(result, certificate, http_result)
		},
		Err(HandshakeError::Failure(stream) | HandshakeError::WouldBlock(stream)) => {
			let status = if messages.fatal_alert != 0 {
				"rejected"
			} else if stream
				.error()
				.io_error()
				.is_some_and(|error| error.kind() == io::ErrorKind::TimedOut)
			{
				"timeout"
			} else if stream.error().ssl_error().is_some_and(|stack| {
				stack.errors().iter().any(|error| {
					matches!(
						error.reason(),
						Some(
							"no ciphers available"
								| "no protocols available"
								| "no suitable signature algorithm"
						)
					)
				})
			}) {
				"client unsupported"
			} else {
				"handshake failed"
			};
			let mut result = row(offer.name, status);
			let certificate = if inspect {
				inspect_certificate(stream.ssl(), target.host, target.anchors)
			} else {
				None
			};
			drop(stream);
			set_messages(&mut result, &messages, false);
			(result, certificate, None)
		},
		Err(HandshakeError::SetupFailure(_)) => (row(offer.name, "client unsupported"), None, None),
	}
}

fn verify_listener(
	target: &Target<'_>,
	report: &mut TlsAddressAudit,
	https: bool,
) -> napi::Result<()> {
	for offer in HYBRID_OFFERS {
		for _ in 0..2 {
			target.cancel.heartbeat()?;
			// The group, certificate and response are evidence from this same connection.
			let (mut row, certificate, response) = probe(target, offer, true, https);
			row.certificate_validation = certificate.as_ref().map(|cert| {
				if cert.chain_truncated {
					"chain truncated".to_owned()
				} else {
					cert.validation.clone()
				}
			});
			row.https_status = response.as_ref().and_then(|result| result.https_status);
			let verified_tls = row.status == "negotiated"
				&& row.protocol.as_deref() == Some("TLSv1.3")
				&& row.group.as_deref() == Some(offer.name)
				&& row.certificate_validation.as_deref() == Some("verified");
			let verified = verified_tls
				&& if https {
					row.https_status.is_some()
				} else {
					!row.certificate_requested
				};
			let retry =
				https && verified_tls && !row.certificate_requested && row.https_status.is_none();
			report.handshakes.push(row);
			if certificate.is_some() {
				report.certificate = certificate;
			}
			if response.is_some() {
				report.headers = response;
			}
			if verified {
				return Ok(());
			}
			if !retry {
				break;
			}
		}
	}
	target.cancel.heartbeat()?;
	let (row, _, _) = probe(target, TLS13, false, false);
	report.handshakes.push(row);
	Ok(())
}

#[napi(ts_args_type = "options: TlsAuditAddressOptions, signal?: AbortSignal")]
pub fn tls_audit_address(
	options: TlsAuditAddressOptions,
	signal: Option<Unknown>,
) -> task::Promise<TlsAddressAudit> {
	let cancel = CancelToken::new(None, signal);
	task::blocking("tls_audit_address", cancel, move |cancel| {
		let ip: IpAddr = options
			.address
			.parse()
			.map_err(|_| Error::from_reason("Expected a numeric IP address"))?;
		if options.port == 0
			|| options.host.len() > 253
			|| options.host.is_empty()
			|| options.trust_pem.len() > 1024 * 1024
			|| !options.request.as_ref().is_none_or(TlsAuditRequest::valid)
			|| (options.host.parse::<IpAddr>().is_err()
				&& !options
					.host
					.bytes()
					.all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'.' | b'_')))
		{
			return Err(Error::from_reason("Invalid TLS probe options"));
		}
		let anchors = X509::stack_from_pem(options.trust_pem.as_bytes())
			.map_err(|_| Error::from_reason("Unable to load TLS trust bundle"))?;
		let verify_https = options.verify_https.unwrap_or(false);
		let listener_protocol = options.listener_protocol.as_deref();
		if !matches!(listener_protocol, None | Some("https" | "tcp")) {
			return Err(Error::from_reason("Invalid listener protocol"));
		}
		let target = Target {
			address: SocketAddr::new(ip, options.port),
			host: &options.host,
			authority_host: if options.host.parse::<std::net::Ipv6Addr>().is_ok() {
				format!("[{}]", options.host)
			} else {
				options.host.clone()
			},
			cancel: &cancel,
			deadline: Instant::now() + ADDRESS_LIMIT,
			anchors: &anchors,
			request: options.request.as_ref(),
			check_redirect: options.headers && listener_protocol.is_none(),
			tcp_only: listener_protocol == Some("tcp"),
			inventory_https: listener_protocol == Some("https"),
		};
		let mut report = TlsAddressAudit {
			address: options.address,
			sni: options
				.host
				.parse::<IpAddr>()
				.is_err()
				.then(|| options.host.clone()),
			client: openssl::version::version().to_owned(),
			handshakes: Vec::new(),
			certificate: None,
			headers: None,
			request: None,
		};
		if let Some(listener_protocol) = listener_protocol {
			verify_listener(&target, &mut report, listener_protocol == "https")?;
			cancel.heartbeat()?;
			return Ok(report);
		}
		if options.request.is_some() && !verify_https {
			let (row, certificate, result) =
				probe(&target, Offer { name: "Authenticated HTTPS request", ..MODERN }, true, true);
			report.handshakes.push(row);
			report.certificate = certificate;
			report.request = result;
			cancel.heartbeat()?;
			return Ok(report);
		}
		for &offer in OFFERS {
			cancel.heartbeat()?;
			let inspect = report.certificate.is_none();
			let (row, certificate, _) = probe(&target, offer, inspect, false);
			report.handshakes.push(row);
			if certificate.is_some() {
				report.certificate = certificate;
			}
		}
		if options.headers || verify_https {
			cancel.heartbeat()?;
			let (row, _, headers) =
				probe(&target, Offer { name: "Authenticated HTTPS headers", ..MODERN }, true, true);
			report.handshakes.push(row);
			if target.request.is_some() {
				report.request = headers;
			} else {
				report.headers = headers;
			}
		}
		for (version, ciphers) in [(TLS13, TLS13_CIPHERS), (TLS12, TLS12_CIPHERS)] {
			if report
				.handshakes
				.iter()
				.any(|row| row.offer == version.name && row.status == "negotiated")
			{
				for &cipher in ciphers {
					cancel.heartbeat()?;
					let (row, _, _) = probe(
						&target,
						Offer { name: cipher, cipher: Some(cipher), ..version },
						false,
						false,
					);
					report.handshakes.push(row);
				}
			}
		}
		report
			.handshakes
			.extend([row("SSL 2.0", "client unsupported"), row("SSL 3.0", "client unsupported")]);
		cancel.heartbeat()?;
		Ok(report)
	})
}

#[cfg(test)]
mod tests;
