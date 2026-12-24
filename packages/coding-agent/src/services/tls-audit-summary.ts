import type { TlsAddressAudit, TlsAuditHandshake } from "@f5-sales-demo/pi-natives";
import {
	type ConfigurationAudit,
	certificateFailed,
	classifyPqc,
	type LiveAudit,
	type TlsAuditReport,
} from "./tls-audit";
import { verifiedListenerRead } from "./tls-audit-evidence";
import type { TlsReadiness } from "./tls-audit-readiness";

const versions = [
	["1.3", "TLSv1.3"],
	["1.2", "TLSv1.2"],
	["1.1", "TLSv1.1"],
	["1.0", "TLSv1"],
] as const;

function anonymousHandshakeAccepted(row: TlsAuditHandshake): boolean {
	return (
		row.status === "negotiated" &&
		row.clientCertificate !== "required" &&
		(!row.certificateRequested || row.clientCertificate === "anonymous accepted")
	);
}

function handshakeStatus(row?: TlsAuditHandshake): string {
	if (!row) return "unverified";
	if (row.clientCertificate === "required") return "client certificate required";
	if (row.status === "rejected")
		return row.certificateRequested ? "rejected after certificate request" : "server rejected";
	if (row.status === "negotiated")
		return anonymousHandshakeAccepted(row) ? "accepted" : "anonymous acceptance unverified";
	return row.status;
}

function protocolStatus(handshakes: TlsAuditHandshake[], version: string, protocol: string): string {
	const observed = handshakes.filter(row => row.protocol === protocol);
	if (observed.some(anonymousHandshakeAccepted)) return "accepted";
	const versionOffer = handshakes.find(row => row.offer === `TLS ${version}`);
	return handshakeStatus(
		observed.find(row => row.clientCertificate === "required") ??
			versionOffer ??
			observed.find(row => row.status === "negotiated"),
	);
}

function certificateStatus({ certificate }: TlsAddressAudit): string {
	if (!certificate) return "Unverified";
	const leaf = certificate.served[0];
	return [
		certificate.trusted ? "Trust verified" : "Trust failed",
		certificate.hostnameMatches ? "Identity matches" : "Identity mismatch",
		leaf && `${leaf.publicKey} · expires ${leaf.notAfter}`,
		!certificate.timeValid && "Chain validity period failed",
		!certificate.serverPurpose && "Invalid TLS server purpose",
		certificate.validation !== "verified" && certificate.validation,
		certificate.chainTruncated && "Chain capture truncated",
	]
		.filter(Boolean)
		.join(" · ");
}

function clientCertificateStatus(handshakes: TlsAuditHandshake[], modern?: TlsAuditHandshake): string {
	const headerProbe = handshakes.find(row => row.offer === "Authenticated HTTPS headers");
	if (headerProbe?.clientCertificate === "anonymous accepted") {
		if (modern?.status === "rejected" && modern.certificateRequested)
			return "Anonymous client accepted for HTTPS headers and rejected in the modern probe";
		return "Anonymous connection accepted";
	}
	const primary =
		modern?.clientCertificate !== "unknown" && modern
			? modern
			: (handshakes.find(
					row => row.clientCertificate === "required" || row.clientCertificate === "anonymous accepted",
				) ?? modern);
	if (primary?.clientCertificate === "required") return "Anonymous connection rejected";
	if (primary?.certificateRequested && primary.status === "rejected")
		return "Anonymous connection rejected after certificate request";
	if (primary?.clientCertificate === "anonymous accepted") return "Anonymous connection accepted";
	if (primary?.clientCertificate === "not requested during handshake") return "No client certificate requested";
	if (primary?.certificateRequested) return "Requested · anonymous acceptance unverified";
	return "Unverified";
}

function summarizeLive(audit: LiveAudit, checks: TlsAuditReport["checks"]) {
	const pqc = classifyPqc(audit);
	let completedHybrid = false;
	let rejectedHybrid = false;
	const addresses = audit.addresses.map((address, index) => {
		const sample = pqc.samples[index]!;
		const { handshakes, headers } = address;
		const modern = handshakes.find(row => row.offer === "Modern");
		const keys = sample.groups.map(group => {
			const offers = handshakes.filter(row => row.group === group);
			if (offers.some(anonymousHandshakeAccepted)) {
				completedHybrid = true;
				return group;
			}
			if (offers.some(row => row.clientCertificate === "required")) {
				rejectedHybrid = true;
				return `${group} selected before mTLS rejection`;
			}
			return `${group} selected · anonymous acceptance unverified`;
		});
		const inconclusive = handshakes.filter(
			row => !["negotiated", "rejected"].includes(row.status) && !/^SSL [23]\.0$/.test(row.offer),
		);
		const limits = [...new Set(inconclusive.map(row => row.status))].map(status => {
			const offers = inconclusive.filter(row => row.status === status);
			return `${status} (${offers.length} offer${offers.length === 1 ? "" : "s"})`;
		});
		const values: Record<string, string> = {
			PQC: keys.join(" · ") || (sample.status === "absent" ? "Hybrid offers rejected" : "Unverified"),
			"TLS versions": versions
				.map(([version, protocol]) => `TLS ${version} ${protocolStatus(handshakes, version, protocol)}`)
				.join(" · "),
			Certificate: certificateStatus(address),
		};
		if (address.sni) values.SNI = address.sni;
		const https = address.request ?? headers;
		if (https) values.HTTPS = https.httpsStatus === undefined ? https.status : `HTTP ${https.httpsStatus}`;
		else if (audit.httpsCheck) values.HTTPS = "No verified HTTPS response";
		const httpsHandshake = handshakes.find(
			row => row.offer === "Authenticated HTTPS headers" || row.offer === "Authenticated HTTPS request",
		);
		if (https?.httpsStatus !== undefined && httpsHandshake?.protocol)
			values.HTTPS = [values.HTTPS, httpsHandshake.protocol, httpsHandshake.group].filter(Boolean).join(" · ");
		const fallback = handshakes.find(row => row.offer === "Classical fallback");
		const modernIsClassical = modern?.group && !sample.groups.includes(modern.group);
		const sameClassicalResult =
			modernIsClassical && modern.group === fallback?.group && handshakeStatus(modern) === handshakeStatus(fallback);
		if (modernIsClassical && !sameClassicalResult)
			values["Mixed-group offer"] = `${modern.group} · ${handshakeStatus(modern)}`;
		if (fallback) {
			const status = [fallback.group, handshakeStatus(fallback)].filter(Boolean).join(" · ");
			values["Classical fallback"] = sameClassicalResult
				? `TLS 1.3 · ${status} in mixed and classical-only offers`
				: `TLS 1.3 · ${status}`;
		}
		if (checks?.mtls || handshakes.some(row => row.certificateRequested || row.clientCertificate === "required"))
			values.mTLS = clientCertificateStatus(handshakes, modern);
		if (checks?.headers || headers) {
			values.HSTS =
				headers?.status === "observed"
					? headers.hsts
						? "Active"
						: "Absent or inactive"
					: `Unverified${headers ? ` · ${headers.status}` : ""}`;
			values["HTTP redirect"] = headers?.redirect ?? "Unverified";
		}
		if (limits.length) values["Probe limits"] = limits.join(" · ");
		return { address: address.address, values };
	});
	const coverage = `${addresses.length} sampled / ${audit.resolved} resolved`;
	const missing = Math.max(0, audit.resolved - addresses.length);
	const samplingLimit = audit.gaps.find(gap => /^Sampled \d+ of \d+ (?:eligible )?resolved addresses\.$/.test(gap));
	const gaps = audit.gaps.filter(gap => gap !== samplingLimit);
	const limited = samplingLimit ? audit.resolved - Number(samplingLimit.split(" ")[1]) : 0;
	const failed = new Set(gaps.filter(gap => /^Native TLS probe unavailable for .+\.$/.test(gap))).size;
	const unsampled = Math.max(0, missing - failed);
	if (unsampled)
		gaps.unshift(
			`${unsampled} resolved address${unsampled === 1 ? "" : "es"} unsampled${limited ? " (sampling limit)" : ""}.`,
		);
	const target = /:\d+$/.test(audit.target) ? audit.target : `${audit.target}:443`;
	const verdict =
		pqc.hybrid && pqc.absent
			? "Mixed hybrid PQC results"
			: pqc.hybrid
				? completedHybrid
					? "Hybrid PQC negotiated"
					: rejectedHybrid
						? "Hybrid PQC selected before mTLS rejection"
						: "Hybrid PQC selected · anonymous acceptance unverified"
				: pqc.absent
					? "Hybrid PQC not observed"
					: "Hybrid PQC unverified";
	const observations: string[] = [];
	if (checks?.mtls && addresses.length) {
		const outcomes = new Set(addresses.map(({ values }) => values.mTLS));
		const [outcome] = outcomes;
		observations.push(outcomes.size > 1 ? "Mixed anonymous-client outcomes" : `mTLS · ${outcome}`);
	}
	if (checks?.headers && audit.addresses.some(({ certificate }) => certificate && certificateFailed(certificate)))
		observations.push("Certificate validation failed");
	const pqcVerdict = pqc.unverified && (pqc.hybrid || pqc.absent) ? `${verdict} · Partial PQC coverage` : verdict;
	return {
		title: audit.scope,
		headline: [...observations, pqcVerdict].join(" · "),
		pqcVerdict,
		observations,
		values: { Endpoint: target, Coverage: coverage },
		addresses,
		gaps,
	};
}

const profiles: Readonly<Record<string, string>> = {
	default_security: "High",
	medium_security: "Medium",
	low_security: "Low",
	custom_security: "Custom",
};

function policy(evidence: ConfigurationAudit["listener"]): string | undefined {
	const selected = evidence.flatMap(({ path, value }) => {
		const key = path.split(".").at(-1)!;
		return path.includes(".tls_config.") && value === "Configured" && Object.hasOwn(profiles, key)
			? [profiles[key]]
			: [];
	});
	if (!selected.length)
		return (
			evidence.find(({ path }) => path.endsWith(".tls_config.effective_policy"))?.value ??
			evidence.find(({ path }) => path.endsWith(".tls_config"))?.value
		);
	const bounds = evidence.flatMap(({ path, value }) => {
		if (path.endsWith(".min_version") || path.endsWith(".max_version")) {
			const bound = path.endsWith(".min_version") ? "minimum" : "maximum";
			const version = value === "TLS_AUTO" ? "automatic" : value.replace(/^TLS(?:v|_)1_([0-3])$/, "TLS 1.$1");
			return [`${bound} ${version}`];
		}
		if (path.endsWith(".cipher_suites")) return [`cipher suites: ${value}`];
		return [];
	});
	return [...selected, ...bounds].join(" · ");
}

function summarizeConfiguration(config: ConfigurationAudit) {
	const values: Record<string, string> = { Resource: config.target, Coverage: config.coverage };
	const listener = config.listener;
	const tlsPolicy = config.policyEvidence?.value ?? policy(listener);
	if (tlsPolicy) values["Configured TLS policy"] = tlsPolicy;
	if (config.policyEvidence) {
		values["Policy field"] = `${config.policyEvidence.path} · ${config.policyEvidence.selection}`;
		values["Policy definition"] = [config.policyEvidence.definition, config.policyEvidence.reference]
			.filter(Boolean)
			.join(" · ");
	}
	const tls13 = listener.find(({ path }) => path.endsWith(".tls_config.tls13_policy"))?.value;
	if (tls13) values["Configured TLS 1.3"] = tls13;
	const coalescing = listener.find(
		({ path, value }) => path.includes(".coalescing_options.") && value === "Configured",
	);
	if (coalescing)
		values["Configured TLS coalescing"] = coalescing.path.endsWith(".strict_coalescing") ? "Strict" : "Default";
	const ports = listener.filter(({ path }) => /^spec\.https(?:_auto_cert)?\.(?:port|port_ranges)$/.test(path));
	if (ports.length) values["Configured HTTPS ports"] = ports.map(({ value }) => value).join(" · ");
	if (config.configurationDomains?.length) values["Configured domains"] = config.configurationDomains.join(", ");
	if (listener.some(({ path, value }) => path === "spec.http" && value === "Configured"))
		values["Listener mode"] = "HTTP";
	else if (listener.some(({ path, value }) => path === "spec.https_auto_cert" && value === "Configured"))
		values["Listener mode"] = "HTTPS · automatic certificate";
	else if (listener.some(({ path, value }) => path === "spec.https" && value === "Configured"))
		values["Listener mode"] = "HTTPS · supplied certificate";
	for (const [suffix, label] of [
		["add_hsts", "Configured HSTS"],
		["http_redirect", "Configured HTTP redirect"],
	] as const) {
		const value = listener.find(({ path }) => path.endsWith(`.${suffix}`))?.value;
		if (value) values[label] = value;
	}
	const clientOptional = listener.find(({ path }) => path.endsWith(".client_certificate_optional"))?.value;
	const useMtls = listener.some(({ path }) => path.endsWith(".use_mtls"));
	const noMtls = listener.some(({ path }) => path.endsWith(".no_mtls"));
	if (useMtls && noMtls) values["Configured mTLS"] = "Conflicting selections";
	else if (useMtls)
		values["Configured mTLS"] =
			clientOptional === "Enabled"
				? "Client certificate optional"
				: clientOptional === "Disabled"
					? "Client certificate required"
					: "Enabled · client certificate requirement unresolved";
	else if (noMtls) values["Configured mTLS"] = "Disabled";
	const pools = config.pools.map(pool => {
		const has = (key: string) => pool.evidence.some(({ path }) => path === `spec.${key}`);
		const verification = [
			["skip_server_verification", "Skipped"],
			["use_server_verification", "Custom verification"],
			["volterra_trusted_ca", "XC trusted CA"],
		]
			.filter(([key]) => has(`use_tls.${key}`))
			.map(([, label]) => label);
		const ca = has("use_tls.use_server_verification.trusted_ca")
			? "CA configured inline"
			: has("use_tls.use_server_verification.trusted_ca_url")
				? "CA configured by reference"
				: undefined;
		const mtls = [
			["no_mtls", "Disabled"],
			["use_mtls", "Inline client identity"],
			["use_mtls_obj", "Referenced client identity"],
		]
			.filter(([key]) => has(`use_tls.${key}`))
			.map(([, label]) => label);
		const tls =
			has("no_tls") && has("use_tls")
				? "Conflicting choices"
				: has("no_tls")
					? "Disabled"
					: has("use_tls")
						? ["Enabled", policy(pool.evidence)].filter(Boolean).join(" · ")
						: "Unverified";
		const sni =
			pool.evidence.find(({ path, value }) => path === "spec.use_tls.sni" && value !== "Configured")?.value ??
			(has("use_tls.disable_sni")
				? "Disabled"
				: has("use_tls.use_host_header_as_sni")
					? "HTTP host header"
					: undefined);
		return {
			address: `${pool.namespace}/${pool.name}`,
			values: {
				TLS: tls,
				"Server verification":
					[verification.join(" / "), ca].filter(Boolean).join(" · ") ||
					(tls === "Disabled" ? "Inapplicable" : "Unverified"),
				...(mtls.length ? { mTLS: mtls.join(" / ") } : {}),
				...(sni ? { SNI: sni } : {}),
				...(pool.gap ? { Coverage: pool.gap } : {}),
			},
		};
	});
	const gaps = config.gaps.map(gap =>
		gap
			.replace(/^spec\.default_route_pools\[(\d+)\]\.pool/, (_, index) => `Default origin pool ${Number(index) + 1}`)
			.replace(
				/^spec\.routes\[(\d+)\]\.simple_route\.origin_pools\[(\d+)\]\.pool/,
				(_, route, pool) => `Route ${Number(route) + 1}, origin pool ${Number(pool) + 1}`,
			)
			.replace(/^spec\.\S+\.certificates\[(\d+)\]/, (_, index) => `Configured certificate ${Number(index) + 1}`),
	);
	return { title: config.scope, values, gaps, pools };
}

function summarizeFindings(report: TlsAuditReport, scope: string, subjects: readonly string[]): string[] {
	const groups = new Map<string, { message: string; subjects: Set<string> }>();
	for (const finding of report.findings.filter(finding => finding.scope === scope)) {
		const subject = subjects.find(subject => finding.evidence.startsWith(`${subject} `));
		let evidence = subject ? finding.evidence.slice(subject.length).replace(/^\s*(?:·\s*)?/, "") : finding.evidence;
		if (subject && finding.id === "TLS_LEGACY_PROTOCOL") evidence = "Legacy protocol accepted.";
		if (subject && finding.id === "TLS_CERTIFICATE_VALIDATION") evidence = "Certificate validation failed.";
		if (finding.id === "XC_TLS_OBSOLETE_PROFILE") evidence = "Configured listener TLS policy is obsolete.";
		const message = `${finding.severity.toUpperCase()} · ${evidence} ${finding.guidance}`;
		const key = `${finding.id}/${message}`;
		const group = groups.get(key) ?? { message, subjects: new Set<string>() };
		if (subject) group.subjects.add(subject);
		groups.set(key, group);
	}
	return [...groups.values()].map(({ message, subjects }) =>
		subjects.size ? `${message} Applies to ${[...subjects].join(", ")}.` : message,
	);
}

export function summarizeTlsAudit(report: TlsAuditReport) {
	const live = (report.reusedListenerEvidence?.observations ?? report.live).map(audit => {
		const summary = summarizeLive(audit, report.checks);
		return {
			...summary,
			findings: summarizeFindings(
				report,
				summary.title,
				summary.addresses.map(item => item.address),
			),
		};
	});
	const configuration = report.configuration && summarizeConfiguration(report.configuration);
	const config = configuration && {
		...configuration,
		findings: summarizeFindings(
			report,
			configuration.title,
			configuration.pools.map(item => item.address),
		),
	};
	const listeners = live.filter(audit => audit.title === "Client to listener");
	const listener = listeners[0];
	const origin = live.find(audit => audit.title === "Direct origin");
	const measured = listener ?? origin;
	const headline =
		listeners.length > 1
			? `Client to listener · ${listeners.length} HTTPS authorities checked`
			: measured
				? `${measured.title} · ${measured.headline}`
				: report.clarification
					? "Listener selection required"
					: config?.values.Coverage === "observed" || config?.values.Coverage === "partial"
						? "Configuration only · live TLS unverified"
						: "TLS audit unavailable";
	return { headline, listener, listeners, config, origin, upstream: report.upstreamTelemetry };
}

export function readinessStatement(verdict: TlsReadiness["verdict"]): string {
	if (verdict === "yes")
		return "Yes. Every configured HTTPS hostname completed certificate-verified hybrid TLS 1.3 and returned an HTTPS response.";
	if (verdict === "no") return "No. Live traffic confirmed a failing hybrid TLS readiness control.";
	return "Audit incomplete. The available configuration and live evidence do not establish hybrid TLS readiness.";
}

export function remediationVerificationStatement(report: TlsAuditReport): string | undefined {
	switch (report.remediationVerification) {
		case "verified":
			return "Remediation verified. The updated listener passed fresh hybrid TLS and HTTPS checks.";
		case "still failing":
			return "Remediation still failing. A fresh TLS check confirmed a failing readiness control.";
		case "inconclusive":
			return "Remediation remains unverified. Successful verification requires a confirmed configuration change and fresh live evidence.";
	}
}

export function reusedListenerStatement(report: TlsAuditReport): string | undefined {
	const reused = report.reusedListenerEvidence;
	if (reused) return `Reused listener evidence captured ${reused.capturedAt}. No new probes were sent.`;
}

export function listenerPolicyAnswer(report: TlsAuditReport): string | undefined {
	const config = report.configuration;
	if (!report.listenerPolicyQuestion || !config || report.clarification) return;
	const policy = config.policyEvidence;
	const tls13 = config.listener.find(({ path }) => path.endsWith(".tls_config.tls13_policy"))?.value;
	const answer = (configuration: string, pqc = "The configuration leaves hybrid PQC negotiation unverified.") =>
		report.listenerPolicyQuestion === "hybrid" ? `${configuration} ${pqc}` : configuration;
	if (!verifiedListenerRead(report))
		return answer("The load balancer configuration read did not establish whether the listener permits TLS 1.3.");
	if (config.listener.some(({ path, value }) => path === "spec.http" && value === "Configured"))
		return answer("The load balancer is configured for HTTP.", "Its listener cannot negotiate TLS or hybrid PQC.");
	if (!policy || policy.selection === "unresolved" || tls13 === "unknown")
		return answer("The available configuration does not establish whether the listener permits TLS 1.3.");
	if (tls13 === "excluded") {
		const maximum = policy.value.match(/ to TLSv1_([0-2])\)$/)?.[1];
		const cap = maximum === undefined ? "" : ` caps the listener at TLS 1.${maximum} and`;
		return answer(
			`The configured policy${cap} excludes TLS 1.3.`,
			"Hybrid PQC negotiation over TLS 1.3 is unavailable under this policy.",
		);
	}
	if (tls13 === "permitted") {
		const [preset, versions] = policy.value.split(" · ");
		return answer(
			versions
				? `The ${policy.selection} ${preset} policy permits ${versions}.`
				: "The configured policy permits TLS 1.3.",
		);
	}
	return answer("The TLS 1.3 policy is unresolved.");
}

export function hasNamedTlsConfigurationSummary(report: TlsAuditReport): boolean {
	const upstream = report.upstreamTelemetry;
	return Boolean(
		report.configuration?.coverage === "observed" &&
			!report.inventory &&
			!report.configuration.route &&
			!report.configuration.remediation &&
			!report.configuration.pools.length &&
			!report.listenerPolicyQuestion &&
			!report.clarification &&
			!report.live.length &&
			!report.listenerBatch &&
			!report.reusedListenerEvidence &&
			(!upstream ||
				(upstream.coverage === "unverified" && !upstream.origin && !upstream.httpStatus && !upstream.requestId)) &&
			!report.clientTelemetry &&
			!report.readiness &&
			!report.remediationVerification &&
			!report.compliance &&
			!report.findings.length,
	);
}

export function renderPreparedTlsAuditAnswer(report: TlsAuditReport): string | undefined {
	if (report.clientTelemetry) return report.clientTelemetry.reason;
	if (report.inventory) return;
	if (report.clarification && !report.configuration) return report.clarification;
	const policyAnswer = listenerPolicyAnswer(report);
	if (policyAnswer) return policyAnswer;
	if (
		!report.configuration ||
		(report.configuration.route && !report.listenerBatch && !report.reusedListenerEvidence) ||
		report.live.some(live => live.scope === "Direct origin")
	)
		return;
	const { config, listeners } = summarizeTlsAudit(report);
	const lines: string[] = [];
	const verification = remediationVerificationStatement(report);
	if (verification) lines.push(verification, "");
	if (report.readiness) lines.push(readinessStatement(report.readiness.verdict), "");
	const reused = reusedListenerStatement(report);
	if (reused) lines.push(reused, "");
	const policy = report.configuration.policyEvidence;
	if (policy) {
		lines.push(
			`**${report.configuration.target}** · ${policy.value} (${policy.selection} at \`${policy.path}\`). [Policy definition](${policy.reference})`,
		);
		if (report.readiness?.verdict === "yes") {
			lines.push(
				"F5 XC supports automatic hybrid key exchange with capable clients. [F5 SaaS release notes](https://docs.f5.com/distributed-cloud/changelog/saas-rel-notes/)",
			);
		}
	} else {
		lines.push(
			`**${report.configuration.target}** · ${config?.values["Listener mode"] ?? "Effective TLS policy unavailable"}.`,
		);
	}
	if (config?.values["Configured mTLS"]) lines.push(`Configured mTLS · ${config.values["Configured mTLS"]}.`);
	if (report.checks?.headers) {
		for (const label of ["Configured HSTS", "Configured HTTP redirect"]) {
			const value = config?.values[label];
			if (value) lines.push(`${label} · ${value}.`);
		}
	}
	if (listeners.length) {
		lines.push(
			"",
			...listeners.map(listener => {
				const observations = listener.addresses.map(({ address, values }) =>
					[
						address,
						values.SNI && `SNI ${values.SNI}`,
						values.PQC,
						values["TLS versions"],
						values.Certificate,
						values.HTTPS,
						report.checks?.headers && `HSTS ${values.HSTS} · HTTP redirect ${values["HTTP redirect"]}`,
						report.checks?.mtls && `mTLS ${values.mTLS}`,
					]
						.filter(Boolean)
						.join(" · "),
				);
				return `- **${listener.values.Endpoint}** · ${listener.pqcVerdict} · ${listener.values.Coverage}. ${[...observations, ...listener.gaps].join(" | ")}`.trimEnd();
			}),
		);
	} else if (!report.listenerBatch) lines.push("Live TLS and HTTPS remain unverified.");
	for (const failure of report.readiness?.failures ?? []) {
		lines.push("", `**${failure.authority} · ${failure.address}**. ${failure.evidence}`, failure.remediation);
	}
	if (report.readiness?.verdict === "no" && report.configuration.remediation && report.listenerCapture)
		lines.push(
			"",
			report.configuration.remediation.guidance,
			"After applying the reviewed change, ask “Verify the TLS remediation” to read the updated policy and repeat the live checks.",
		);
	lines.push(...(config?.gaps ?? []));
	if (report.listenerBatch?.remaining.length)
		lines.push(
			`Remaining HTTPS hostnames (${report.listenerBatch.remaining.length}) · ${report.listenerBatch.remaining.join(", ")}.`,
		);
	else if (report.listenerBatch && !listeners.length) lines.push("No HTTPS hostnames remain in this batch.");
	if (report.compliance) lines.push(report.compliance);
	if (report.clarification) lines.push(report.clarification);
	return lines.join("\n");
}
