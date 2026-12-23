import { jsonFields, mutationUid, validMutationSegment } from "@f5-sales-demo/pi-resource-management";

type Fields = Record<string, unknown>;
type Observation = { field: string; value: string };
export type DnsRecord = { type: "CNAME" | "TXT"; name: string; value: string };

export interface CertificateProvisioning {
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

function automaticListener(spec: unknown): boolean {
	return jsonFields(jsonFields(spec)?.https_auto_cert) !== undefined;
}

export function requestsAutomaticCertificate(payload: string | undefined): boolean {
	return automaticListener(jsonFields(JSON.parse(payload ?? "null"))?.spec);
}

export function observeCertificate(
	target: NonNullable<ReturnType<typeof namedHttpLoadBalancer>>,
	resource: Fields | undefined,
	options?: { expectedUid?: string; verifiedAutomaticCreate?: boolean },
): CertificateProvisioning | undefined {
	const metadata = jsonFields(resource?.metadata);
	const identified = metadata?.name === target.name && metadata.namespace === target.namespace;
	const uid = identified ? mutationUid(resource) : undefined;
	const expectedUid = options?.expectedUid;
	const evidence: CertificateProvisioning = {
		status: "unknown",
		observations: [],
		uid,
		dnsRecords: [],
		recheck: {
			method: "GET",
			path: target.path,
			expectedCertificateUid: expectedUid ?? uid,
			guidance: "Use a named GET in the same XC context when you next check certificate status.",
		},
	};
	if (!identified || (expectedUid && expectedUid !== uid)) {
		if (!expectedUid && !options?.verifiedAutomaticCreate) return;
		evidence.reason = uid
			? "A different resource UID occupies this name. This GET cannot verify the earlier certificate."
			: "The named response did not confirm the earlier resource identity.";
		return evidence;
	}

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
		![spec, getSpec, jsonFields(resource?.create_form)?.spec, jsonFields(resource?.replace_form)?.spec].some(
			automaticListener,
		) &&
		!fields.some(
			([field, value]) =>
				typeof value === "string" &&
				(pendingCertificateStates.has(value) ||
					certificateRateLimited.has(value) ||
					value === "AutoCertError" ||
					(field.endsWith(".auto_cert_state") && value === "CertificateValid")),
		)
	)
		return;

	for (const [field, value] of fields) {
		if (typeof value === "string" && value.trim()) evidence.observations.push({ field, value });
	}
	const [state] = evidence.observations.map(observation => observation.value);
	if (!state || evidence.observations.some(observation => observation.value !== state)) {
		evidence.reason = state ? "XC returned conflicting certificate states." : "XC returned no certificate state.";
		return evidence;
	}
	if (state === "CertificateValid") {
		evidence.status = "valid";
	} else if (pendingCertificateStates.has(state)) {
		if (certificateDnsWaiting.has(state)) {
			for (const [, value] of info) {
				if (!Array.isArray(value?.dns_records)) continue;
				for (const entry of value.dns_records) {
					const record = jsonFields(entry);
					const { type, name, value: destination } = record ?? {};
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
		if (evidence.dnsRecords.length) {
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
	} else {
		evidence.reason = "XC returned a state that does not establish certificate readiness.";
	}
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
		...(uid ? [`Observed resource UID ${uid}.`] : []),
		...dnsRecords.map(({ type, name, value }) => `XC supplied ${type} ${name} → ${value}`),
		...(evidence.handoff
			? [
					`Certificate handoff ${evidence.handoff.id}. Use domain_challenge_pending with action start and this handoffId unless the user requested create-only.`,
				]
			: []),
		recheck.guidance,
		`Next check in the same XC context: ${recheck.method} ${recheck.path}${
			recheck.expectedCertificateUid ? ` with expectedCertificateUid "${recheck.expectedCertificateUid}"` : ""
		}.`,
	];
}
