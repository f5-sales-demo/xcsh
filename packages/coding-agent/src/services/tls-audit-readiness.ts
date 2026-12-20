import type { TlsAddressAudit } from "@f5-sales-demo/pi-natives";
import {
	certificateFailed,
	f5TlsReference,
	isHybridTlsGroup,
	parseAuditEndpoint,
	type TlsAuditReport,
} from "./tls-audit";

export interface TlsReadinessFailure {
	control: "protocol" | "certificate" | "mtls";
	authority: string;
	address: string;
	evidence: string;
	remediation: string;
}

export interface TlsReadiness {
	verdict: "yes" | "no" | "unqualified";
	failures: TlsReadinessFailure[];
}

function httpsHandshake(address: TlsAddressAudit) {
	return address.handshakes.find(
		row => row.offer === "Authenticated HTTPS headers" || row.offer === "Authenticated HTTPS request",
	);
}

function verifiedHybridHttps(address: TlsAddressAudit): boolean {
	const response = address.request ?? address.headers;
	const handshake = httpsHandshake(address);
	return Boolean(
		address.certificate &&
			!certificateFailed(address.certificate) &&
			!address.certificate.chainTruncated &&
			response?.status === "observed" &&
			response.httpsStatus !== undefined &&
			handshake?.status === "negotiated" &&
			handshake.protocol === "TLSv1.3" &&
			isHybridTlsGroup(handshake.group),
	);
}

function addressFailures(
	authority: string,
	address: TlsAddressAudit,
	configuration: NonNullable<TlsAuditReport["configuration"]>,
	tls13Excluded: boolean,
): TlsReadinessFailure[] {
	const failures: TlsReadinessFailure[] = [];
	const add = (control: TlsReadinessFailure["control"], evidence: string, remediation: string) =>
		failures.push({ control, authority, address: address.address, evidence, remediation });
	const max = configuration.listener.find(row => row.path.endsWith(".custom_security.max_version"));
	const tls13 = address.handshakes.find(row => row.offer === "TLS 1.3");
	const tls12 = address.handshakes.find(row => row.offer === "TLS 1.2");
	if (
		tls13Excluded &&
		max?.path === `${configuration.policyEvidence?.path}.max_version` &&
		tls13?.status === "rejected" &&
		tls13.alert === 70 &&
		tls12?.status === "negotiated"
	) {
		add(
			"protocol",
			`${max.path} is ${max.value}. The address accepted TLS 1.2 and rejected TLS 1.3 with a protocol-version alert.`,
			`Select the F5 High policy or raise ${max.path} to TLSv1_3 and include the required TLS 1.3 cipher suites. [F5 TLS policy definition](${f5TlsReference})`,
		);
	}
	const certificate = address.certificate;
	if (certificate && certificateFailed(certificate)) {
		const binding = configuration.listener.find(row => /\.(?:tls_certificates|certificates)$/.test(row.path));
		const mode = configuration.listener.find(
			row => row.path === "spec.https_auto_cert" && row.value === "Configured",
		);
		const change = !certificate.hostnameMatches
			? "Serve a certificate whose subject alternative name covers this hostname."
			: !certificate.timeValid
				? "Renew the served certificate and any expired intermediates."
				: !certificate.trusted
					? "Serve the full certificate chain from a CA trusted by the verifying client."
					: "Serve a certificate chain valid for TLS server authentication.";
		const configured = binding?.path ?? mode?.path;
		add(
			"certificate",
			`Certificate verification returned ${certificate.validation}.${configured ? ` XC certificate configuration · ${configured}.` : ""}`,
			`${change}${configured ? ` Review the certificate selected by ${configured}.` : ""}`,
		);
	}
	const mtls = configuration.listener.find(row => row.path.endsWith(".use_mtls") && row.value === "Configured");
	const optional = configuration.listener.find(row => row.path === `${mtls?.path}.client_certificate_optional`);
	const certificateRequired = address.handshakes.some(
		row => row.status === "rejected" && row.clientCertificate === "required" && row.alert === 116,
	);
	const httpsResponded = [address.request, address.headers].some(
		response => response?.status === "observed" && response.httpsStatus !== undefined,
	);
	if (mtls && optional?.value === "Disabled" && certificateRequired && !httpsResponded) {
		add(
			"mtls",
			`${mtls.path} is configured and ${optional.path} is disabled. The listener sent TLS alert 116 (certificate_required) and the anonymous HTTPS probe received no HTTP response.`,
			`Verify with a client certificate accepted by the CA configured under ${mtls.path}.`,
		);
	}
	return failures;
}

/** A negative verdict requires a witnessed failing control and its investigated remediation. */
export function qualifyTlsReadiness(report: TlsAuditReport): TlsReadiness {
	const configuration = report.configuration;
	const policy = configuration?.policyEvidence;
	if (
		!configuration ||
		!policy ||
		policy.selection === "unresolved" ||
		report.configurationRequests?.[0]?.status !== 200 ||
		!report.configurationRequests[0].path.endsWith(
			`/namespaces/${configuration.target.replace("/", "/http_loadbalancers/")}`,
		)
	)
		return { verdict: "unqualified", failures: [] };

	const tlsConfigPath = policy.path.replace(/(\.tls_config)\.[^.]+$/, "$1");
	const tls13Policy = configuration.listener.find(row => row.path === `${tlsConfigPath}.tls13_policy`)?.value;
	const targets = configuration.probeEndpoints?.map(endpoint => parseAuditEndpoint(endpoint).authority) ?? [];
	const results = report.live.filter(row => row.scope === "Client to listener" && targets.includes(row.target));
	const failures = results.flatMap(row =>
		row.addresses.flatMap(address => addressFailures(row.target, address, configuration, tls13Policy === "excluded")),
	);
	if (failures.length) return { verdict: "no", failures };
	const complete =
		tls13Policy === "permitted" &&
		targets.length > 0 &&
		targets.length === configuration.configurationDomains?.length &&
		targets.every(target =>
			results.some(
				row =>
					row.target === target &&
					row.resolved > 0 &&
					row.addresses.length === row.resolved &&
					row.addresses.every(
						address => address.sni === parseAuditEndpoint(target).host && verifiedHybridHttps(address),
					),
			),
		);
	return { verdict: complete ? "yes" : "unqualified", failures: [] };
}
