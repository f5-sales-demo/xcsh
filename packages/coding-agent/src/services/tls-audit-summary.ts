import type { TlsAddressAudit } from "@f5-sales-demo/pi-natives";
import {
	type ConfigurationAudit,
	certificateFailed,
	classifyPqc,
	type LiveAudit,
	type TlsAuditReport,
} from "./tls-audit";

const versions = [
	["TLS 1.3", "TLSv1.3"],
	["TLS 1.2", "TLSv1.2"],
	["TLS 1.1", "TLSv1.1"],
	["TLS 1.0", "TLSv1"],
] as const;

function outcomes(values: string[], missing = 0): string {
	const counts = new Map<string, number>();
	for (const value of values) counts.set(value, (counts.get(value) ?? 0) + 1);
	if (missing) counts.set("Unverified", (counts.get("Unverified") ?? 0) + missing);
	if (!counts.size) return "Unverified";
	return [...counts].map(([value, count]) => (counts.size === 1 ? value : `${value} (${count})`)).join(" · ");
}

function certificateStatus({ certificate }: TlsAddressAudit): string {
	if (!certificate) return "Unverified";
	const key = certificate.served[0]?.publicKey;
	return certificateFailed(certificate)
		? `Validation failed (${certificate.validation})`
		: ["Verified", key].filter(Boolean).join(" · ");
}

function clientCertificateStatus({ handshakes }: TlsAddressAudit): string {
	const modern = handshakes.find(row => row.offer === "Modern");
	if (modern?.clientCertificate === "required") return "Required · anonymous connection rejected";
	if (modern?.clientCertificate === "anonymous accepted") return "Anonymous connection accepted";
	if (modern?.clientCertificate === "not requested during handshake")
		return "No certificate requested in the sampled handshake";
	if (modern?.certificateRequested) return "Requested · anonymous acceptance unverified";
	return "Unverified";
}

function summarizeLive(audit: LiveAudit, checks: TlsAuditReport["checks"], includeAddressEvidence: boolean) {
	const { hybrid, absent, unverified, groups, samples } = classifyPqc(audit);
	const pqc =
		hybrid && absent
			? "Mixed across sampled addresses"
			: hybrid
				? "Hybrid PQC negotiated"
				: absent && !unverified
					? "Hybrid PQC not observed"
					: "Could not verify";
	const { addresses } = audit;
	const counts = [
		hybrid && `${hybrid} hybrid`,
		absent && `${absent} without observed hybrid`,
		unverified && `${unverified} unverified`,
	].filter(Boolean);
	const missing = Math.max(0, audit.resolved - addresses.length);
	const values: Record<string, string> = {
		[audit.scope]: audit.target,
		PQC: [pqc, ...groups, counts.join(", ")].filter(Boolean).join(" · "),
		"TLS versions":
			versions
				.flatMap(([offer, protocol]) => {
					const results = addresses.flatMap(address => {
						const row = address.handshakes.find(row => row.offer === offer);
						if (
							row?.status === "negotiated" ||
							address.handshakes.some(row => row.status === "negotiated" && row.protocol === protocol)
						)
							return ["accepted"];
						if (row?.status === "rejected" && !row.certificateRequested) return ["rejected"];
						return row ? ["Unverified"] : [];
					});
					if (!results.length) return [];
					while (results.length < Math.max(addresses.length, audit.resolved)) results.push("unverified");
					return [`${offer} ${outcomes(results)}`];
				})
				.join(" · ") || "Unverified",
		"Certificate authentication": outcomes(addresses.map(certificateStatus), missing),
	};
	if (includeAddressEvidence && samples.length > 1 && new Set(samples.map(sample => sample.status)).size > 1) {
		values["PQC by address"] = samples
			.map(({ address, status, groups }) => {
				const outcome =
					status === "hybrid" ? groups.join(", ") : status === "absent" ? "hybrid PQC not observed" : "unverified";
				return `${address} · ${outcome}`;
			})
			.join(" / ");
	}
	if (!groups.length) {
		const classical = [
			...new Set(
				addresses.flatMap(address =>
					address.handshakes
						.filter(row => row.offer === "Modern" && row.status === "negotiated" && row.group)
						.map(row => row.group!),
				),
			),
		];
		if (classical.length) values["Modern key agreement"] = classical.join(", ");
	}
	if (checks?.headers || addresses.some(address => address.headers)) {
		values.HSTS = outcomes(
			addresses.map(({ headers }) =>
				headers?.status === "observed" ? (headers.hsts ? "Active" : "Absent or inactive") : "Unverified",
			),
			missing,
		);
		values["HTTP redirect"] = outcomes(
			addresses.map(({ headers }) =>
				headers && headers.redirect !== "not tested" ? headers.redirect : "Unverified",
			),
			missing,
		);
	}
	if (checks?.mtls || addresses.some(address => address.handshakes.some(row => row.certificateRequested))) {
		values.mTLS = outcomes(addresses.map(clientCertificateStatus), missing);
	}
	const limits = [
		...new Set(
			addresses.flatMap(address =>
				address.handshakes.filter(row => !["negotiated", "rejected"].includes(row.status)).map(row => row.status),
			),
		),
	];
	if (audit.gaps.length || limits.length) values["Probe limits"] = [...audit.gaps, ...limits].join(" · ");
	const headline =
		checks?.headers && values["Certificate authentication"]?.includes("Validation failed")
			? "Certificate validation failed"
			: checks?.mtls && values.mTLS
				? `mTLS · ${values.mTLS}`
				: pqc;
	return { headline, values };
}

function summarizeConfiguration(config: ConfigurationAudit): Record<string, string> {
	const values: Record<string, string> = { [config.scope]: `${config.target} · ${config.coverage}` };
	const names: Record<string, string> = {
		default_security: "High",
		medium_security: "Medium",
		low_security: "Low",
		custom_security: "Custom",
	};
	const profiles = config.listener.flatMap(({ path, value }) => {
		const key = path.split(".").at(-1)!;
		if (path.includes(".tls_config.") && value === "Configured" && Object.hasOwn(names, key)) return [names[key]!];
		return [];
	});
	const bounds = config.listener.flatMap(({ path, value }) => {
		if (path.endsWith(".min_version")) return [`minimum ${value}`];
		if (path.endsWith(".max_version")) return [`maximum ${value}`];
		return [];
	});
	if (profiles.length) values["Configured TLS policy"] = [...profiles, ...bounds].join(" · ");
	const ports = config.listener.filter(({ path }) => /^spec\.https(?:_auto_cert)?\.(?:port|port_ranges)$/.test(path));
	if (ports.length) values["Configured HTTPS ports"] = ports.map(({ value }) => value).join(" · ");
	const domains = config.configurationDomains;
	if (domains?.length) {
		const more = domains.length > 3 ? ` · ${domains.length - 3} more in expanded evidence` : "";
		values["Configured domains"] = domains.slice(0, 3).join(", ") + more;
	}
	return values;
}

export function summarizeTlsAudit(report: TlsAuditReport, includeAddressEvidence = false) {
	const live = report.live.map(audit => summarizeLive(audit, report.checks, includeAddressEvidence));
	const headline =
		live[0]?.headline ??
		(report.configuration?.coverage === "observed" || report.configuration?.coverage === "partial"
			? "Configuration only · live TLS unverified"
			: "Could not verify");
	const rows = live.map(item => item.values);
	if (report.configuration) rows.push(summarizeConfiguration(report.configuration));
	if (report.upstreamTelemetry) rows.push({ "XC to origin": "Unverified · correlated telemetry required" });
	if (report.clarification) rows.push({ "Next step": report.clarification });
	return { headline, rows };
}
