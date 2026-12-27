import type { TenantOverviewQuery } from "../services/tenant-overview";
import {
	isTenantOverviewFieldId,
	type TenantOverviewFieldId,
	tenantOverviewFieldIds,
	tenantOverviewFields,
} from "../services/tenant-overview-fields";

export const TENANT_OVERVIEW_TOOL = "xcsh_tenant-overview";

type Resolution =
	| { query: TenantOverviewQuery }
	| { clarification: string; loginOptions?: true }
	| { interpret: string };
export type TenantOverviewIntent = Resolution & { remainder: string[] };

const clarification = "Which Tenant Overview or Login Options field would you like to see?";
const locators: readonly (readonly [TenantOverviewFieldId, RegExp])[] = [
	["tenantName", /\btenant (?:name|slug)\b/i],
	["tenantId", /\btenant (?:id|identifier)\b/i],
	["displayName", /\bdisplay name\b/i],
	["company", /\b(?:company|organization) (?:name|is)|\bcompany\b.*\btenant\b/i],
	["logo", /\b(?:tenant |company |custom )?(?:logo|branding)\b/i],
	["ipv4", /\b(?:ipv4|both default vips?|default (?:public )?vip)\b/i],
	["ipv6", /\b(?:ipv6|both default vips?)\b/i],
	[
		"logStorageRegion",
		/\b(?:log(?:ging)? storage|(?:persistent |tenant )?logs? (?:are )?stored|(?:region|geography)\b.*\b(?:persistent |tenant )?logs?\b|(?:persistent |tenant )?logs?\b.*\b(?:region|geography))\b/i,
	],
	["sso", /\b(?:sso|single sign[- ]on)\b/i],
	["scim", /\bscim\b/i],
	["otp", /\b(?:otp|one[- ]time passwords?)\b/i],
	["apiCertificateExpiry", /\bapi cert(?:ificate)?s?\b.*\b(?:expir\w*|last|lifetime|valid\w*)\b/i],
	["apiTokenExpiry", /\bapi tokens?\b.*\b(?:expir\w*|last|lifetime|valid\w*)\b/i],
	["kubeconfigExpiry", /\bkube[ -]?configs?\b.*\b(?:expir\w*|last|lifetime|valid\w*)\b/i],
	["credentialRetention", /\b(?:expired credentials|credentials?\s+(?:auto[- ]deletion|retention))\b/i],
	["absoluteTimeout", /\babsolute (?:session )?(?:timeout|expir\w*)\b/i],
	["idleTimeout", /\b(?:idle|inactivity) (?:session )?(?:timeout|expir\w*)\b/i],
	["maxLoginFailures", /\b(?:brute[- ]force detection|(?:failed login attempts|login failures))\b/i],
	["passwordLength", /\b(?:password (?:minimum |min )?length|(?:minimum|min) password length)\b/i],
	["passwordExpiry", /\b(?:password (?:expir\w*|lifetime)|(?:expiry|expiration) (?:of )?(?:my |the )?password)\b/i],
	["passwordDigits", /\b(?:(?:minimum|min)\b.*\bdigits?|digits?\b.*\brequired)\b/i],
	["passwordLowercase", /\b(?:lowercase characters?|minimum lowercase)\b/i],
	["passwordUppercase", /\b(?:uppercase characters?|minimum uppercase)\b/i],
	["passwordSpecial", /\b(?:special characters?|password symbols)\b/i],
	["passwordHistory", /\bpassword (?:history|reuse)\b/i],
	["passwordDisallowUsername", /\busername\b.*\bpassword\b/i],
	["supportAccess", /\b(?:support access|support\b.*\b(?:has|have|allowed)\b.*\baccess)\b/i],
	["flowCollection", /\bflow collection\b/i],
	["flowAnomalyDetection", /\b(?:flow )?anomaly detection\b/i],
	["publicIps", /\b(?:public ip (?:inventory|addresses)|public ips|allocated public ip(?:s| addresses)?)\b/i],
];

const groups: readonly (readonly [RegExp, readonly TenantOverviewFieldId[]])[] = [
	[/\b(?:tenant identity|identity settings)\b/i, ["tenantName", "tenantId", "displayName", "company", "logo"]],
	[/\b(?:login|sign[- ]in) (?:options|settings)\b/i, ["sso", "scim", "otp"]],
	[
		/\b(?:credential(?:s)? expiry (?:policy|settings)|credential expiry limits)\b/i,
		["apiCertificateExpiry", "apiTokenExpiry", "kubeconfigExpiry", "credentialRetention"],
	],
	[
		/(?<!\bidle )(?<!\babsolute )\b(?:session (?:expiration|timeouts?)|session expiry)\b/i,
		["absoluteTimeout", "idleTimeout"],
	],
	[/\bpassword (?:policy|requirements|rules)\b/i, tenantOverviewFieldIds.filter(id => id.startsWith("password"))],
	[/\bflow analysis\b/i, ["flowCollection", "flowAnomalyDetection"]],
];

const tenantIp = /\b(?:tenant(?:'s|’s)? (?:default |public )?ip(?: address)?|default public ip(?: address)?)\b/i;
const full =
	/^(?:please )?(?:(?:show|give|open|display|list) (?:me )?(?:the |my |our )?(?:full |complete )?(?:(?:(?:current|active) )?tenant (?:overview|settings)|all (?:the )?(?:tenant )?settings)|(?:full |complete )?(?:(?:current|active) )?tenant (?:overview|settings)|all (?:the )?(?:tenant )?settings|(?:(?:show|give) me (?:the )?(?:information|details|an overview) (?:about|on|of)|tell me about) (?:the |my |our )?(?:current |active )?tenant)[.!?]?$/i;
const clauses =
	/[;\n]+|[.?!](?=\s)|,?\s+(?:and\s+then|then)\s+|,?\s+and\s+(?=(?:please\s+)?(?:also\s+)?(?:show|list|check|find|read|open|tell|fetch|get|give|count|confirm|what|which|how|is|are|can you|iam|quotas?)\b)|,\s+(?=(?:and\s+)?(?:show|list|check|find|read|open|fetch|count|what|which|how|is|are|iam|quotas?)\b)/gi;
const mutation =
	/^(?:please\s+)?(?:(?:can|could|would) you\s+)?(?:enable|disable|set|turn|change|update|edit|reset|delete|configure|modify|adjust|extend|increase|decrease|remove|create|rotate)\b/i;
const explanation =
	/^(?:please\s+)?(?:(?:can|could|would) you\s+)?(?:explain|define|what does\b.*\bmean|how (?:can|do|should|would) (?:i|we|you))\b/i;
const unrelated =
	/\b(?:load balancers?|origin pools?|workload|namespace|workspaces?|source code|files?|dns records?|service credentials?|iam|quotas?|incident(?:s| response)?)\b/i;
const definition = /^(?:what (?:is|are)|what['’]s) (?:an? )?(?:ipv[46]|sso|scim|otp|a vip)[.!?]?$/i;
const namedScope =
	/\b(?:(?:switch|select|activate) (?:to )?(?:tenant|context|profile)\b|(?:of|in|from|for|on) (?:tenant|context|profile)\s+(?!(?:overview|settings|policy|configuration)\b)[\w.-]+|(?:of|in|from|for|on)\s+[\w]+(?:-[\w]+)+\b)/i;
const domain = /\b(?:tenant (?:settings|overview|policy|configuration)|login options|tenant default)\b/i;
const eventRecordResidency =
	/\b(?:where|in which (?:region|geography)) do (?:the )?(?:tenant )?(?:event|log) records? persist\b/i;
const unsupportedLoginDetail =
	/\b(?:callback|issuer|metadata|redirect|login domains?|identity provider|saml (?:certificates?|endpoints?))\b/i;
const follow = /^(?:and\b|also\b|what about\b|how about\b|and what about\b)/i;
const referent = /\b(?:the other (?:one|address|value)|that(?: one| setting)?|it|same (?:one|setting|value))\b/i;

function fieldsFor(clause: string, explicit: boolean): TenantOverviewFieldId[] {
	const found = new Set<TenantOverviewFieldId>();
	// Collect group phrases independently from their constituent aliases.
	for (const [pattern, ids] of groups) if (pattern.test(clause)) for (const id of ids) found.add(id);
	for (const [id, pattern] of locators) if (pattern.test(clause)) found.add(id);
	if (!found.has("ipv4") && !found.has("ipv6") && tenantIp.test(clause)) found.add("ipv4");
	if ((explicit || domain.test(clause)) && eventRecordResidency.test(clause)) found.add("logStorageRegion");
	return tenantOverviewFieldIds.filter(id => found.has(id));
}

function resolveClause(
	clause: string,
	previous: readonly TenantOverviewFieldId[] | undefined,
	explicit: boolean,
): Resolution | undefined {
	const text = clause.trim().replace(/\s+/g, " ");
	if (
		!text ||
		mutation.test(text) ||
		explanation.test(text) ||
		definition.test(text) ||
		/^(?:no|never|do not|don['’]t|avoid|skip|without)\b/i.test(text) ||
		/\b(?:example|documentation)\b/i.test(text)
	)
		return;
	const exclusion = /\s+(?:except(?: for)?|excluding|but not|without)\s+(.+)$/i.exec(text);
	const base = exclusion ? text.slice(0, exclusion.index) : text;
	if (full.test(base) && !exclusion) return { query: { mode: "overview" } };
	const fields = full.test(base) ? tenantOverviewFieldIds : fieldsFor(base, explicit);
	if (
		(namedScope.test(text) || /\b(?:across|for|from) (?:all|both|multiple) (?:managed )?tenants\b/i.test(text)) &&
		(fields.length || domain.test(text))
	) {
		return {
			clarification: "Select the requested tenant with /context, then ask the Tenant Overview question again.",
		};
	}
	if (unrelated.test(base)) return;
	if (unsupportedLoginDetail.test(base) && fields.some(id => id === "sso" || id === "scim" || id === "otp")) {
		return {
			clarification:
				"Tenant Overview can read the enabled state of SSO, SCIM, and OTP. Provider details are in Login Options.",
			loginOptions: true,
		};
	}
	if (fields.length) {
		const excluded = exclusion ? fieldsFor(exclusion[1]!, explicit) : [];
		const selected = fields.filter(id => !excluded.includes(id));
		if (!selected.length || (exclusion && !excluded.length)) return { clarification };
		return { query: { mode: "fields", fields: selected } };
	}
	if (previous?.length && (follow.test(text) || /^(?:what|how)\b/i.test(text)) && referent.test(text)) {
		if (/\bother\b/i.test(text) && previous.length === 1) {
			const [id] = previous;
			if (id === "ipv4" || id === "ipv6")
				return { query: { mode: "fields", fields: [id === "ipv4" ? "ipv6" : "ipv4"] } };
		}
		return { clarification };
	}
	if (explicit || domain.test(text) || (previous?.length && follow.test(text))) return { interpret: text };
}

export function resolveTenantOverviewIntent(
	question: string,
	previous?: readonly TenantOverviewFieldId[],
	explicit = false,
): TenantOverviewIntent | undefined {
	if (question.length > 2400 || question.startsWith("/")) return;
	const parts = question
		.replace(/^(\s*(?:for|in|under|from) (?:the )?(?:tenant (?:overview|settings)|login options)),\s*/i, "$1 ")
		.split(clauses)
		.map(part => part.trim().replace(/,$/, ""))
		.filter(Boolean);
	if (parts.length > 10) return;
	const fields = new Set<TenantOverviewFieldId>();
	const remainder: string[] = [];
	const uncertain: string[] = [];
	let overview = false;
	let clarificationResult: Extract<Resolution, { clarification: string }> | undefined;
	for (const part of parts) {
		const resolved = resolveClause(part, previous, explicit);
		if (!resolved) remainder.push(part);
		else if ("interpret" in resolved) uncertain.push(resolved.interpret);
		else if ("clarification" in resolved) clarificationResult = resolved;
		else if (resolved.query.mode === "overview") overview = true;
		else for (const field of resolved.query.fields) fields.add(field);
	}
	if (clarificationResult) return { ...clarificationResult, remainder };
	if (overview) return { query: { mode: "overview" }, remainder: [...remainder, ...uncertain] };
	if (fields.size) return { query: { mode: "fields", fields: [...fields] }, remainder: [...remainder, ...uncertain] };
	if (uncertain.length) return { interpret: uncertain.join("\n"), remainder };
	if (explicit) return { clarification, remainder: [] };
}

export const TENANT_OVERVIEW_ROUTING_PROMPT = [
	"The caller is asking about F5 XC. Select the configured values they want to read from the active tenant.",
	"A phrase such as 'For Tenant Overview' introduces the subject. Use the question that follows it. The request can describe a setting in ordinary words without naming the field, the tenant, or the product.",
	"Return only a JSON object with a fields array of exact IDs from the list below. Return an empty array for changes, explanations, unrelated settings, or a genuinely unresolved reference. Never infer a different tenant, add fields, or answer the question.",
	"Examples:",
	'Which geography retains tenant log records? → {"fields":["logStorageRegion"]}',
	'How long can a signed-in session remain inactive? → {"fields":["idleTimeout"]}',
	'How many attempts at sign-in are allowed to fail? → {"fields":["maxLoginFailures"]}',
	'What is the maximum lifetime of a credential used for programmatic API access? → {"fields":["apiTokenExpiry"]}',
	'Show the default addresses for both internet protocols → {"fields":["ipv4","ipv6"]}',
	'Turn on two-factor sign-in → {"fields":[]}',
	"Available fields:",
	...tenantOverviewFieldIds.map(id => id + " = " + tenantOverviewFields[id].label),
].join("\n");

export function parseTenantOverviewSelection(raw: string | undefined): TenantOverviewFieldId[] | undefined {
	try {
		const result = JSON.parse(raw ?? "");
		if (
			!result ||
			Object.keys(result).length !== 1 ||
			!Array.isArray(result.fields) ||
			!result.fields.length ||
			result.fields.length > tenantOverviewFieldIds.length ||
			!result.fields.every(isTenantOverviewFieldId)
		)
			return;
		return [...new Set<TenantOverviewFieldId>(result.fields)];
	} catch {
		return;
	}
}
