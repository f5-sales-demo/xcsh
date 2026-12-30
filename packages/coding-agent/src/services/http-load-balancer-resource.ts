import { prompt } from "@f5-sales-demo/pi-utils";
import { type ConsoleContext, consoleApiIdentity } from "../internal-urls/console-links";
import type { InventoryResourceDocument } from "../modes/components/artifact-destination";
import summaryTemplate from "../prompts/system/http-load-balancer-summary.md" with { type: "text" };
import { apiFields, parseApiJson } from "../tools/xcsh-api-presentation";
import { type InventorySubject, namedInventoryItem } from "./console-inventory";
import { inventoryFieldValue } from "./http-load-balancer-fields";
import {
	InventoryReadError,
	inventoryReadPath,
	isInventoryDns,
	isInventoryObjectName,
} from "./http-load-balancer-inventory";
import type { AnalyzeInventory } from "./inventory-analysis";
import { referenceLocation } from "./inventory-resource-dependencies";
import {
	inventoryDocumentTable,
	inventoryResourceDocument,
	inventoryValuesTable,
	joinInventorySections,
} from "./inventory-resource-document";
import { loadBalancerPoolWeights } from "./origin-pool-inventory-read";
import { auditListenerConfiguration } from "./tls-audit";
import type { XCSHApiClient } from "./xcsh-api-client";

type Scope = InventorySubject & { namespace: string };

const certificateStates = new Set([
	"AutoCertDisabled",
	"DnsDomainVerification",
	"AutoCertStarted",
	"PreDomainChallengePending",
	"DomainChallengeStarted",
	"DomainChallengePending",
	"DomainChallengeVerified",
	"AutoCertFinalize",
	"CertificateInvalid",
	"CertificateValid",
	"AutoCertNotApplicable",
	"AutoCertRateLimited",
	"AutoCertGenerationRetry",
	"AutoCertError",
	"AutoCertAccountRateLimited",
	"AutoCertDomainRateLimited",
	"CertificateExpired",
]);

const routeTypes = {
	simple_route: "Route to origins",
	redirect_route: "Redirect",
	direct_response_route: "Direct response",
	custom_route_object: "Custom route reference",
} as const;

function scopedReference(value: unknown, kind: string, scope: Scope) {
	const ref = referenceLocation(apiFields(value), scope.namespace, kind, scope);
	if (ref && isInventoryObjectName(ref.name)) return `${ref.namespace}/${ref.name}`;
}

function configuredRoutes(
	spec: Record<string, unknown>,
	scope: Scope,
	text: ReturnType<typeof inventoryResourceDocument>["text"],
) {
	if (!Array.isArray(spec.routes)) return undefined;
	return spec.routes.map((raw, index) => {
		const row = apiFields(raw);
		const types = Object.entries(routeTypes).filter(([key]) => apiFields(row?.[key]));
		const [kind, action] = types.length === 1 ? types[0]! : [undefined, "Unreported"];
		const simple = kind === "simple_route" ? apiFields(row?.simple_route) : undefined;
		const pools = Array.isArray(simple?.origin_pools)
			? simple.origin_pools
					.map(weight => scopedReference(apiFields(weight)?.pool, "origin_pool", scope))
					.filter(Boolean)
			: [];
		const ref =
			kind === "custom_route_object"
				? scopedReference(apiFields(row?.custom_route_object)?.route_ref, "route", scope)
				: undefined;
		// Only select known path selectors. Raw matches can contain header values and credentials.
		const matches = Array.isArray(simple?.match) ? simple.match : [];
		const paths = matches.flatMap(match => {
			const path = apiFields(apiFields(match)?.path);
			const keys = ["prefix", "path"].filter(key => typeof path?.[key] === "string");
			if (keys.length !== 1) return [];
			const value = path?.[keys[0]!];
			return typeof value === "string" && /^\/[a-zA-Z0-9/._~-]{0,119}$/.test(value) ? [value] : [];
		});
		return [String(index + 1), action, text(paths.join(", ")), text(ref ?? pools.join(", "))] as const;
	});
}

function analysisFor(
	facts: Readonly<Record<string, string>>,
	coverage: string,
	analyze: AnalyzeInventory,
	signal: AbortSignal,
) {
	const keys = Object.keys(facts);
	const render = (order: readonly string[]) => joinInventorySections([...order.map(id => `- ${facts[id]}`), coverage]);
	return analyze(
		{
			resourceLabel: "HTTP Load Balancer",
			prepare: () => ({
				systemPrompt: prompt.render(summaryTemplate),
				messages: [{ role: "user", content: JSON.stringify(facts), timestamp: Date.now() }],
			}),
			render: output => {
				const parsed = apiFields(parseApiJson(output));
				const order = parsed?.order;
				const valid =
					Array.isArray(order) &&
					order.length > 0 &&
					order.length <= 3 &&
					new Set(order).size === order.length &&
					order.every(id => typeof id === "string" && Object.hasOwn(facts, id));
				return render(valid ? order : keys);
			},
			fallback: () => render(keys),
		},
		signal,
	);
}

export async function readHttpLoadBalancerResource(
	client: Pick<XCSHApiClient, "readHttpLoadBalancerInventory">,
	name: string,
	scope: Scope,
	checkCurrent: () => void,
	signal: AbortSignal,
	console?: ConsoleContext,
	analyze?: AnalyzeInventory,
): Promise<InventoryResourceDocument> {
	const { namespace, secrets = [] } = scope;
	const { text, link, consoleLinks } = inventoryResourceDocument(secrets, console);
	const title = `${namespace}/${name}`;
	const path = inventoryReadPath(namespace, { name });
	checkCurrent();
	signal.throwIfAborted();
	const response = await client.readHttpLoadBalancerInventory(namespace, { name }, crypto.randomUUID(), signal);
	checkCurrent();
	signal.throwIfAborted();
	const object = namedInventoryItem(response, scope, name);
	if (!object) return { markdown: `## ${text(title)}\n\nXC could not find this HTTP load balancer.` };
	if (!consoleApiIdentity(path, response.body))
		throw new InventoryReadError("XC could not verify the requested HTTP load balancer identity.");

	const { spec } = object;
	const listener = auditListenerConfiguration(spec, namespace, scope.tenantId ?? scope.tenant);
	const modes = {
		http: "HTTP",
		https: "HTTPS",
		https_auto_cert: "HTTPS with automatic certificate",
		unknown: undefined,
	} as const;
	const mode = modes[listener.mode];
	const httpPort = apiFields(spec.http)?.port;
	const port =
		listener.mode === "http"
			? typeof httpPort === "number" && Number.isInteger(httpPort) && httpPort >= 1 && httpPort <= 65535
				? httpPort
				: undefined
			: listener.port;
	const disabled = object.metadata?.disable === true;
	const domains = Array.isArray(spec.domains)
		? [
				...new Set(
					spec.domains.filter((domain): domain is string => typeof domain === "string" && isInventoryDns(domain)),
				),
			]
		: undefined;
	const certificate =
		typeof spec.cert_state === "string" && certificateStates.has(spec.cert_state)
			? spec.cert_state.replace(/([a-z])([A-Z])/g, "$1 $2").replace(/^Dns\b/, "DNS")
			: undefined;
	const expiry = inventoryFieldValue(response.body, "spec.auto_cert_info.auto_cert_expiry");
	const expiryText = expiry?.split(", ").every(value => /^\d{4}-\d\d-\d\dT[\d:.]+(?:Z|[+-]\d\d:\d\d)$/.test(value))
		? text(expiry)
		: undefined;

	const routes = configuredRoutes(spec, scope, text);
	const { weights, routeRefs, incomplete } = loadBalancerPoolWeights("http", spec);
	const refs = weights.map(weight => scopedReference(apiFields(weight)?.pool, "origin_pool", scope));
	const pools = [...new Set(refs.filter((ref): ref is string => ref !== undefined))];
	const partial =
		incomplete ||
		!mode ||
		(listener.mode !== "http" && !listener.listenerResolved) ||
		!routes ||
		routeRefs.length > 0 ||
		refs.some(ref => !ref) ||
		routes.some(route => route[1] === "Unreported") ||
		(Array.isArray(spec.domains) && domains?.length !== new Set(spec.domains).size);
	const coverage = partial
		? "Configuration coverage is partial. Some listener, route, or origin settings could not be verified."
		: "";
	const settings = inventoryValuesTable([
		["Listener", mode ?? "Unreported"],
		["Port", port === undefined ? "Unreported" : String(port)],
		["Configuration", disabled ? "Disabled" : undefined],
		[
			"Domains",
			domains?.length
				? text(domains.join(", "))
				: Array.isArray(spec.domains) && !spec.domains.length
					? "None configured"
					: "Unreported",
		],
		["TLS policy", text(listener.effectivePolicy.policy)],
		["Certificate status", mode && listener.mode !== "http" ? (text(certificate) ?? "Unreported") : undefined],
		["Certificate expiry", expiryText],
	]);
	const facts = {
		listener:
			(disabled ? "Disabled configuration. " : "") +
			(mode
				? `Configured listener is ${mode}${port === undefined ? "." : ` on port ${port}.`}`
				: "Listener mode could not be verified."),
		routes: routes
			? `XC returned ${routes.length} configured routing rules.`
			: "XC did not return the routing rules.",
		origins: `${pools.length} distinct origin pool references were verified in the configuration.`,
		...(certificate && {
			certificate: `XC reported certificate status ${text(certificate) ?? "Unreported"}.`,
		}),
	};
	return {
		markdown: joinInventorySections([
			`## ${link(title, path, response.body)}`,
			settings,
			"### Routes",
			routes?.length
				? inventoryDocumentTable(["Order", "Action", "Path", "Origin pools or route"], routes)
				: routes
					? "No routing rules configured."
					: "XC did not return the routing rules.",
			"### Origin pools",
			pools.length ? pools.map(pool => `- ${text(pool)}`).join("\n") : "No origin pool references were verified.",
			coverage,
		]),
		consoleLinks,
		...(analyze && {
			analyze: (analysisSignal: AbortSignal) => analysisFor(facts, coverage, analyze, analysisSignal),
		}),
	};
}
