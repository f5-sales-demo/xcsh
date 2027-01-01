import { jsonFields, mutationUid, validMutationSegment } from "@f5-sales-demo/pi-resource-management";

type Fields = Record<string, unknown>;
type Observation = { field: string; value: string };
export type DnsRecord = { type: "CNAME" | "TXT"; name: string; value: string };

const stages = {
	AutoCertInitialize: "initializing",
	AutoCertStarted: "initializing",
	DomainChallengeStarted: "challenge_started",
	DnsDomainVerification: "dns_verification",
	PreDomainChallengePending: "dns_verification",
	DomainChallengePending: "dns_verification",
	DomainChallengeVerified: "domain_verified",
	AutoCertFinalize: "finalizing",
	AutoCertGenerationRetry: "retrying",
	CertificateValid: "issued",
	AutoCertRateLimited: "rate_limited",
	AutoCertAccountRateLimited: "rate_limited",
	AutoCertDomainRateLimited: "rate_limited",
	AutoCertError: "generation_error",
	CertificateInvalid: "invalid",
	CertificateExpired: "expired",
	AutoCertDisabled: "disabled",
	AutoCertNotApplicable: "not_applicable",
} as const;

type Stage =
	| (typeof stages)[keyof typeof stages]
	| "missing"
	| "conflicting"
	| "unrecognized"
	| "identity_changed"
	| "api_error";
export type CertificateLifecycle = {
	stage: Stage;
	rawState?: string;
	sourceFields: Observation[];
	stageElapsedSeconds: number;
	httpStatus?: number;
	findings: string[];
	nextAction: string;
	requestId?: string;
	listener?: { mode: "automatic_https" | "custom_https" | "http" | "unknown"; domains: string[] };
	rateLimit?: { scope: "ca" | "account" | "domain"; retryAfter?: string };
	certificateFields?: Observation[];
};

export interface CertificateProvisioning {
	lifecycle: CertificateLifecycle;
	status: "valid" | "pending" | "attention" | "unknown";
	handoff?: { id: string; namespace: string; name: string; uid: string; domains: string[] };
	observations: Observation[];
	uid?: string;
	reason?: string;
	dnsRecords: DnsRecord[];
	recheck: {
		method: "GET";
		path: string;
		expectedCertificateUid?: string;
		afterSeconds?: number;
		guidance: string;
	};
}

export const pendingCertificateStates = new Set([
	"AutoCertInitialize",
	"DnsDomainVerification",
	"AutoCertStarted",
	"PreDomainChallengePending",
	"DomainChallengeStarted",
	"DomainChallengePending",
	"DomainChallengeVerified",
	"AutoCertFinalize",
	"AutoCertGenerationRetry",
]);
export const certificateDnsWaiting = new Set([
	"DnsDomainVerification",
	"PreDomainChallengePending",
	"DomainChallengePending",
]);
export const certificateRateLimited = new Set([
	"AutoCertRateLimited",
	"AutoCertAccountRateLimited",
	"AutoCertDomainRateLimited",
]);
export const certificateErrors = new Set(["AutoCertError", "CertificateInvalid", "CertificateExpired"]);

export function namedHttpLoadBalancer(path: string) {
	const match = /^\/api\/config\/namespaces\/([^/?#]+)\/http_loadbalancers\/([^/?#]+)\/?(?:\?[^#]*)?$/.exec(path);
	if (!match) return;
	try {
		const namespace = decodeURIComponent(match[1]!);
		const name = decodeURIComponent(match[2]!);
		if (validMutationSegment(namespace) && validMutationSegment(name)) {
			return { namespace, name, path: path.split("?", 1)[0]!.replace(/\/$/, "") };
		}
	} catch {
		// Malformed encoding cannot bind a named resource.
	}
}

export function certificateSpecs(resource: Fields | undefined) {
	return [
		resource?.spec,
		resource?.get_spec,
		jsonFields(resource?.replace_form)?.spec,
		jsonFields(resource?.create_form)?.spec,
	].map(jsonFields);
}

function listenerEvidence(resource: Fields | undefined): CertificateLifecycle["listener"] {
	const specs = certificateSpecs(resource);
	const modes = (["https_auto_cert", "https", "http"] as const).filter(key =>
		specs.some(spec => jsonFields(spec?.[key])),
	);
	const mode =
		modes.length === 1
			? ({ https_auto_cert: "automatic_https", https: "custom_https", http: "http" } as const)[modes[0]!]
			: "unknown";
	const domains = [
		...new Set(
			specs
				.flatMap(spec => (Array.isArray(spec?.domains) ? spec.domains : []))
				.filter((domain): domain is string => typeof domain === "string"),
		),
	];
	return { mode, domains };
}

function automaticListener(spec: unknown): boolean {
	return jsonFields(jsonFields(spec)?.https_auto_cert) !== undefined;
}

export function requestsAutomaticCertificate(payload: string | undefined): boolean {
	return automaticListener(jsonFields(JSON.parse(payload ?? "null"))?.spec);
}

export function observeCertificate(
	target: NonNullable<ReturnType<typeof namedHttpLoadBalancer>>,
	resource: Fields | undefined,
	options?: {
		expectedUid?: string;
		verifiedAutomaticCreate?: boolean;
		verificationCheck?: boolean;
		requestId?: string;
		status?: number;
		retryAfter?: string;
	},
): CertificateProvisioning | undefined {
	const metadata = jsonFields(resource?.metadata);
	const identified = metadata?.name === target.name && metadata.namespace === target.namespace;
	const uid = identified ? mutationUid(resource) : undefined;
	const expectedUid = options?.expectedUid;
	const observations: Observation[] = [];
	const evidence: CertificateProvisioning = {
		lifecycle: {
			stage: "missing",
			stageElapsedSeconds: 0,
			sourceFields: observations,
			findings: [],
			nextAction: "Read the named load balancer in the active XC scope.",
			requestId: options?.requestId,
			httpStatus: options?.status,
		},
		status: "unknown",
		observations,
		uid,
		dnsRecords: [],
		recheck: {
			method: "GET",
			path: target.path,
			expectedCertificateUid: expectedUid ?? uid,
			guidance: "Use a named GET in the same XC login profile when you next check certificate status.",
		},
	};
	const lifecycle = evidence.lifecycle;
	if (options?.status !== undefined && options.status !== 200) {
		lifecycle.stage = options.status === 404 && expectedUid ? "identity_changed" : "api_error";
		evidence.reason = options.status
			? `Named load balancer GET returned HTTP ${options.status}.`
			: "Named load balancer GET was unavailable.";
		lifecycle.findings.push(evidence.reason);
		return evidence;
	}
	if (!identified || (expectedUid && expectedUid !== uid)) {
		if (!expectedUid && !options?.verifiedAutomaticCreate && !options?.verificationCheck) return;
		lifecycle.stage = "identity_changed";
		evidence.reason = uid
			? "A different resource UID occupies this name. This GET cannot verify the earlier certificate."
			: "The named response did not establish the load balancer identity.";
		lifecycle.findings.push(evidence.reason);
		return evidence;
	}

	lifecycle.listener = listenerEvidence(resource);
	const spec = jsonFields(resource?.spec);
	const getSpec = jsonFields(resource?.get_spec);
	const info = [
		["spec.auto_cert_info", jsonFields(spec?.auto_cert_info)],
		["get_spec.auto_cert_info", jsonFields(getSpec?.auto_cert_info)],
		["auto_cert_info", jsonFields(resource?.auto_cert_info)],
	] as const;
	const fields = [
		["spec.cert_state", spec?.cert_state],
		["get_spec.cert_state", getSpec?.cert_state],
		...info.map(([field, value]) => [`${field}.auto_cert_state`, value?.auto_cert_state] as const),
	] as const;
	if (
		!expectedUid &&
		!options?.verifiedAutomaticCreate &&
		!options?.verificationCheck &&
		![spec, getSpec, jsonFields(resource?.create_form)?.spec, jsonFields(resource?.replace_form)?.spec].some(
			automaticListener,
		) &&
		!fields.some(
			([field, value]) =>
				typeof value === "string" &&
				(pendingCertificateStates.has(value) ||
					certificateRateLimited.has(value) ||
					certificateErrors.has(value) ||
					value === "AutoCertDisabled" ||
					value === "AutoCertNotApplicable" ||
					(field.endsWith(".auto_cert_state") && value === "CertificateValid")),
		)
	)
		return;

	for (const [field, value] of fields) {
		if (typeof value === "string" && value.trim()) observations.push({ field, value });
	}
	const [state] = evidence.observations.map(observation => observation.value);
	if (!state || evidence.observations.some(observation => observation.value !== state)) {
		evidence.reason = state ? "XC returned conflicting certificate states." : "XC returned no certificate state.";
		lifecycle.stage = state ? "conflicting" : "missing";
		lifecycle.findings.push(evidence.reason);
		return evidence;
	}
	lifecycle.rawState = state;
	lifecycle.stage = Object.hasOwn(stages, state) ? stages[state as keyof typeof stages] : "unrecognized";
	lifecycle.certificateFields = info.flatMap(([field, fields]) =>
		["auto_cert_issuer", "auto_cert_subject", "auto_cert_expiry"].flatMap(key => {
			const value = fields?.[key];
			return typeof value === "string" && value.trim() ? [{ field: `${field}.${key}`, value }] : [];
		}),
	);
	if (pendingCertificateStates.has(state)) {
		for (const [, value] of info) {
			if (!Array.isArray(value?.dns_records)) continue;
			for (const entry of value.dns_records) {
				const { type, name, value: destination } = jsonFields(entry) ?? {};
				if (
					(type === "CNAME" || type === "TXT") &&
					typeof name === "string" &&
					/^_acme-challenge\.[\w.-]+$/i.test(name) &&
					typeof destination === "string" &&
					destination.trim() &&
					!evidence.dnsRecords.some(
						record => record.type === type && record.name === name && record.value === destination,
					)
				)
					evidence.dnsRecords.push({ type, name, value: destination });
			}
		}
	}
	if (state === "CertificateValid") {
		evidence.status = "valid";
		lifecycle.nextAction = "Check public TLS independently of XC issuance.";
	} else if (pendingCertificateStates.has(state)) {
		if (certificateDnsWaiting.has(state) && evidence.dnsRecords.length) {
			evidence.status = "attention";
			evidence.recheck.guidance =
				"Publish the challenge records supplied by XC in authoritative DNS. Recheck after they resolve publicly.";
		} else {
			evidence.status = "pending";
			evidence.recheck.afterSeconds = 60;
			evidence.recheck.guidance =
				"Recheck in about one minute. DNS validation and CA processing can take several minutes.";
		}
	} else if (certificateRateLimited.has(state) || certificateErrors.has(state)) {
		evidence.status = "attention";
		evidence.recheck.guidance = certificateRateLimited.has(state)
			? "Check the CA rate limit and recheck after the limit clears."
			: "Review the certificate error in XC and recheck after it is addressed.";
	} else if (lifecycle.stage === "disabled" || lifecycle.stage === "not_applicable") {
		evidence.reason = `XC reports ${state}. Listener mode: ${lifecycle.listener?.mode ?? "unknown"}.`;
		lifecycle.findings.push(evidence.reason);
		evidence.recheck.guidance =
			lifecycle.listener?.mode === "automatic_https"
				? "Verify the automatic HTTPS settings in XC and check whether issuance is enabled."
				: "Review the listener and request a conversion proposal for automatic HTTPS if eligible.";
		lifecycle.nextAction = evidence.recheck.guidance;
	} else {
		evidence.reason = "XC returned an unrecognized certificate state.";
		lifecycle.findings.push(evidence.reason);
	}
	if (lifecycle.stage === "domain_verified") {
		evidence.recheck.guidance = "XC verified the configured domains. Continue polling for finalization and issuance.";
	} else if (lifecycle.stage === "finalizing") {
		evidence.recheck.guidance = "XC finalized the certificate order. Continue polling for issuance.";
	} else if (lifecycle.stage === "rate_limited") {
		lifecycle.rateLimit = {
			scope:
				state === "AutoCertAccountRateLimited"
					? "account"
					: state === "AutoCertDomainRateLimited"
						? "domain"
						: "ca",
			retryAfter: options?.retryAfter,
		};
		lifecycle.findings.push(`XC reports a ${lifecycle.rateLimit.scope} rate limit.`);
		if (options?.retryAfter) lifecycle.findings.push(`XC Retry-After: ${options.retryAfter}.`);
	} else if (certificateErrors.has(state)) {
		lifecycle.findings.push(
			{
				AutoCertError:
					"XC reported a certificate generation error. The named GET does not identify the CA-side cause.",
				CertificateInvalid:
					"XC reported an invalid certificate. Check the issuer, subject and public TLS evidence.",
				CertificateExpired: "XC reported an expired certificate. Review the expiry and renewal evidence.",
			}[state] ?? "",
		);
	} else if (state === "AutoCertGenerationRetry") {
		lifecycle.findings.push("XC reported a previous generation failure and expects to retry.");
	}
	if (evidence.status === "attention" || evidence.status === "pending")
		lifecycle.nextAction = evidence.recheck.guidance;
	return evidence;
}

export const certificateStatusLabel: Record<CertificateProvisioning["status"], string> = {
	valid: "Certificate valid",
	pending: "Certificate pending",
	attention: "Certificate needs attention",
	unknown: "Certificate unknown",
};

export function certificateEvidenceLines(evidence: CertificateProvisioning): string[] {
	const { observations, uid, dnsRecords, recheck, reason } = evidence;
	return [
		`${certificateStatusLabel[evidence.status]}.`,
		...observations.map(({ field, value }) => `${field} = ${value}`),
		...(reason ? [reason] : []),
		...(evidence.lifecycle?.findings ?? []).filter(finding => finding !== reason),
		...(evidence.lifecycle?.certificateFields ?? []).map(({ field, value }) => `${field} = ${value}`),
		...(uid ? [`Observed resource UID ${uid}.`] : []),
		...dnsRecords.map(({ type, name, value }) => `XC supplied ${type} ${name} → ${value}`),
		...(evidence.handoff
			? [
					`Certificate handoff ${evidence.handoff.id}. Use domain_challenge_pending with action start and this handoffId unless the user requested create-only.`,
				]
			: []),
		recheck.guidance,
		`Next check in the same XC login profile: ${recheck.method} ${recheck.path}${
			recheck.expectedCertificateUid ? ` with expectedCertificateUid "${recheck.expectedCertificateUid}"` : ""
		}.`,
	];
}
