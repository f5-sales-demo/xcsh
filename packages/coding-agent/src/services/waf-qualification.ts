import type { CoverageReport } from "./waf-coverage";
import type { WafEvidence } from "./waf-evidence";
import type { Signature } from "./waf-signatures";

export interface ProtectionTarget {
	id: string;
	signatures: Signature[];
}

export interface WafQualification {
	verdict: "yes" | "no" | "failed";
	reason: string;
	scope?: string;
	configuration?: string[];
	traffic?: string;
	remediation?: string[];
}

export function qualificationFailed(reason: string): WafQualification {
	return { verdict: "failed", reason };
}

export function qualifyWafProtection(
	coverage: CoverageReport,
	evidence: WafEvidence,
	targets: ProtectionTarget[],
): WafQualification {
	const [row] = coverage.rows;
	const route = row?.routes?.[0];
	if (coverage.rows.length !== 1 || row?.routes?.length !== 1 || !route?.policy || !route.settings)
		return qualificationFailed("The request could not be bound to one verified route and firewall policy.");
	if (evidence.application !== `${row.kind}/${row.name}`)
		return qualificationFailed("The traffic and configuration name different applications.");
	const event = evidence.event;
	if (evidence.status !== "observed" || event?.type?.toLowerCase() !== "waf_sec_event")
		return qualificationFailed("The supplied request has no unique verified WAF event.");
	if (!event.site || !row.verifiedSites?.includes(event.site))
		return qualificationFailed("The signature catalog at the request's serving site is unverified.");
	const ids = new Set(event.signatures.map(signature => signature.id));
	const matches = route.signatures.filter(item => ids.has(item.signature.id));
	if (
		!targets.length ||
		targets.some(
			target => !target.signatures.some(signature => matches.some(match => match.signature.id === signature.id)),
		)
	)
		return qualificationFailed("The WAF event does not prove a signature match for every requested vulnerability.");
	const protectedScope = `${evidence.namespace} · ${row.kind}/${row.name} · ${route.route} · ${event.site}`;
	const scope = {
		scope: protectedScope,
		configuration: matches.map(
			match =>
				`${route.policy} · ${route.settings?.mode} · signature ${match.signature.id} · ${match.signature.accuracy} ${match.action} · ${match.reason}`,
		),
		traffic: `${event.time} · request ${evidence.request.requestId} · actual WAF action ${event.action}`,
	};
	if (event.action?.toLowerCase() === "block" && matches.every(item => item.status === "Configured to block"))
		return { verdict: "yes", reason: "Verified blocking for this request and route.", ...scope };
	if (event.action?.toLowerCase() === "report" && matches.every(item => item.status === "Monitoring or staged")) {
		const remediation = new Set<string>();
		for (const match of matches) {
			if (match.action === "SIG_REPORT") {
				remediation.add(`Set the ${match.signature.accuracy} accuracy action to Block on ${route.policy}.`);
			} else if (match.reason === "WAF monitoring") {
				remediation.add(`Change ${route.policy} from Monitoring to Blocking on the verified route.`);
			} else if (match.reason.startsWith("staged on ")) {
				remediation.add(
					`Review staging for signature ${match.signature.id} on ${route.policy} and promote it to enforcement after validation.`,
				);
			} else {
				return qualificationFailed("The current route configuration does not explain the observed report action.");
			}
		}
		return {
			verdict: "no",
			reason: "The matching WAF event reported the request and the verified route configuration explains the gap.",
			...scope,
			remediation: [...remediation],
		};
	}
	return qualificationFailed(
		"The observed WAF action and verified route configuration do not establish the same verdict.",
	);
}
