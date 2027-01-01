import type { ConsoleInventoryRoute } from "../internal-urls/console-inventory-types";
import type { ConsoleContext } from "../internal-urls/console-links";
import type { InventoryResourceDocument } from "../modes/components/artifact-destination";
import { apiFields, sensitiveField } from "../tools/xcsh-api-presentation";
import {
	consoleInventoryLink,
	consoleInventoryRoute,
	type InventorySubject,
	inventoryResourceType,
	namedInventoryItem,
} from "./console-inventory";
import { type AnalyzeInventory, analyzeInventoryFacts } from "./inventory-analysis";
import {
	type InventoryDocumentText,
	inventoryDocumentTable,
	inventoryResourceDocument,
	inventoryValuesTable,
	joinInventorySections,
} from "./inventory-resource-document";
import {
	APP_FIREWALL_PATH,
	enforcementMode,
	policyServerMatch,
	RATE_LIMITER_POLICY_PATH,
	WAAP_INVENTORY_ROUTES,
} from "./waap-inventory-fields";
import { latestOpenApiVersion, readOpenApiCatalog } from "./waap-inventory-read";
import { readWaapUsage } from "./waap-resource-usage";
import type { XCSHApiClient } from "./xcsh-api-client";

type Fields = Record<string, unknown>;
type Subject = InventorySubject & { namespace: string };
type Document = ReturnType<typeof inventoryResourceDocument>;

function selection(spec: Fields, choices: Record<string, string>) {
	const configured = Object.entries(choices).filter(([key]) => apiFields(spec[key]));
	return configured.length === 1 ? configured[0]![1] : undefined;
}

function firewallSummary(spec: Fields, text: InventoryDocumentText) {
	const detection = apiFields(spec.detection_settings);
	const settings = detection ?? spec;
	const staging = selection(settings, {
		disable_staging: "Disabled",
		stage_new_and_updated_signatures: "New and updated signatures",
		stage_new_signatures: "New signatures",
	});
	const stagingDays = text(
		apiFields(settings.stage_new_and_updated_signatures ?? settings.stage_new_signatures)?.staging_period,
	);
	const bot = apiFields(settings.bot_protection_setting ?? spec.bot_protection_setting);
	const signatures = apiFields(settings.signature_selection_setting);
	return inventoryValuesTable([
		["Enforcement mode", enforcementMode(spec) ?? "Unreported"],
		["Detection settings", detection ? "Custom" : apiFields(spec.default_detection_settings) ? "Default" : undefined],
		["Signature staging", staging && (stagingDays ? `${staging} · ${stagingDays} days` : staging)],
		[
			"Signature selection",
			signatures &&
				selection(signatures, {
					only_high_accuracy_signatures: "High accuracy",
					high_medium_accuracy_signatures: "High and medium accuracy",
					high_medium_low_accuracy_signatures: "High, medium and low accuracy",
				}),
		],
		[
			"Signature protection",
			signatures &&
				selection(signatures, {
					default_signature_setting: "Default",
					signature_settings_by_accuracy: "Configured by accuracy",
				}),
		],
		[
			"Violation settings",
			selection(settings, { default_violation_settings: "Default", violation_settings: "Custom" }),
		],
		[
			"Threat campaigns",
			selection(settings, { enable_threat_campaigns: "Enabled", disable_threat_campaigns: "Disabled" }),
		],
		[
			"False positive suppression",
			selection(settings, { enable_suppression: "Enabled", disable_suppression: "Disabled" }),
		],
		[
			"Bot protection",
			bot ? "Custom" : apiFields(settings.default_bot_setting ?? spec.default_bot_setting) ? "Default" : undefined,
		],
		["Good bot action", text(bot?.good_bot_action)],
		["Suspicious bot action", text(bot?.suspicious_bot_action)],
		["Malicious bot action", text(bot?.malicious_bot_action)],
	]);
}

function readableField(key: string) {
	return (key.charAt(0).toUpperCase() + key.slice(1)).replaceAll("_", " ");
}

function matchValue(value: unknown, text: InventoryDocumentText, depth = 0): string | undefined {
	if (depth === 4 && typeof value === "object") return "…";
	if (Array.isArray(value)) {
		const matches = value
			.slice(0, 12)
			.map(entry => matchValue(entry, text, depth + 1))
			.filter(Boolean);
		return [...matches, ...(value.length > 12 ? ["…"] : [])].join(", ") || undefined;
	}
	const fields = apiFields(value);
	if (fields) {
		return (
			Object.entries(fields)
				.filter(([key]) => /^[a-z][a-z0-9_]*$/.test(key) && !sensitiveField(key))
				.map(([key, value]) => {
					const shown = matchValue(value, text, depth + 1);
					return readableField(key) + (shown ? ` ${shown}` : "");
				})
				.join(", ") || undefined
		);
	}
	return text(typeof value === "boolean" ? String(value) : value);
}

const matchFields = {
	any_asn: "Any ASN",
	asn_list: "ASN list",
	asn_matcher: "ASN matcher",
	any_country: "Any country",
	country_list: "Country list",
	any_ip: "Any IP",
	ip_matcher: "IP matcher",
	ip_prefix_list: "IP prefix list",
	domain_matcher: "Domain",
	headers: "Headers",
	http_method: "HTTP method",
	path: "Path",
	segment_policy: "Segment policy",
};

function rateLimiterSummary(spec: Fields, namespace: string, text: InventoryDocumentText) {
	const server = policyServerMatch(spec);
	const match = server && matchValue(server[1], text);
	const summary = inventoryValuesTable([
		["Server match", server && match ? (server[0] === match ? match : `${server[0]} · ${match}`) : "Unreported"],
	]);
	const heading = "### Rules";
	if (!Array.isArray(spec.rules)) return [summary, heading, "XC did not report the policy rules."];
	if (!spec.rules.length) return [summary, heading, "No rules configured."];
	const rows = spec.rules.map((value, index) => {
		const rule = apiFields(value);
		const settings = apiFields(rule?.spec);
		const name = text(apiFields(rule?.metadata)?.name);
		if (!settings) return [String(index + 1), name, "Unreported", "Unreported"];
		const conditions = Object.entries(matchFields).flatMap(([key, label]) => {
			const value = settings[key];
			if (value == null) return [];
			if (key === "headers") {
				// Header names describe the match without disclosing configured values.
				const names = Array.isArray(value)
					? value.map(header => text(apiFields(header)?.name)).filter(Boolean)
					: [];
				return [names.length ? `${label} · ${names.join(", ")}` : label];
			}
			const condition = matchValue(value, text);
			return [condition ? `${label} · ${condition}` : label];
		});
		const action = selection(settings, {
			apply_rate_limiter: "Apply rate limiter",
			bypass_rate_limiter: "Bypass rate limiter",
			custom_rate_limiter: "Custom rate limiter",
		});
		const ref = apiFields(settings.custom_rate_limiter);
		const reference =
			action === "Custom rate limiter" && typeof ref?.name === "string"
				? text(`${ref.namespace || namespace}/${ref.name}`)
				: undefined;
		return [
			String(index + 1),
			name,
			conditions.join("; ") || "Unreported",
			action && (reference ? `${action} · ${reference}` : action),
		];
	});
	return [summary, heading, inventoryDocumentTable(["Order", "Rule", "Match", "Action"], rows)];
}

const partialUsage = "Relationship coverage is partial. XC could not verify every configuration read.";
const rateLimiterUsage = "Reverse usage coverage is unavailable for Rate Limiter Policies.";

function usageFact(count: number) {
	return `XC verified ${count} configuration usage ${count === 1 ? "reference" : "references"}.`;
}

function renderUsage(usage: Awaited<ReturnType<typeof readWaapUsage>>, document: Document) {
	return joinInventorySections([
		"### Used by",
		...usage.matches.map(
			({ label, path, item, detail }) =>
				`- ${document.link(label, path, item, undefined, true)}${detail ? ` · ${document.text(detail)}` : ""}`,
		),
		usage.incomplete ? partialUsage : "",
		(!usage.matches.length &&
			(usage.incomplete
				? "No references were verified in the available configuration."
				: "No configured references found.")) ||
			"",
	]);
}

export async function readWaapResourceDocument(
	client: XCSHApiClient,
	route: ConsoleInventoryRoute,
	name: string,
	scope: Subject,
	checkCurrent: () => void,
	signal: AbortSignal,
	console?: ConsoleContext,
	analyze?: AnalyzeInventory,
	collectionNamespace?: string,
) {
	const available = () => {
		checkCurrent();
		signal.throwIfAborted();
	};
	const { namespace, secrets = [] } = scope;
	const title = `${namespace}/${name}`;
	const document = inventoryResourceDocument(secrets, console);
	const { text, link, consoleLinks } = document;
	const collectionTitle = (collection: ConsoleInventoryRoute | undefined, viewNamespace: string) => {
		const url = collection && consoleInventoryLink(console, collection, viewNamespace)?.url;
		if (!url || secrets.some(secret => secret && url.includes(secret))) return text(title);
		consoleLinks.add(url);
		return `[${text(title)}](<${url}>)`;
	};
	const report = (
		sections: readonly string[],
		resourceLabel: string,
		facts: Readonly<Record<string, string>>,
		coverage = "",
	): InventoryResourceDocument => ({
		markdown: joinInventorySections(sections),
		consoleLinks,
		...(analyze && {
			analyze: (analysisSignal: AbortSignal) =>
				analyzeInventoryFacts(resourceLabel, facts, coverage, analyze, checkCurrent, analysisSignal),
		}),
	});
	available();
	if (route.reader?.kind === "openapi-files") {
		const { files } = await readOpenApiCatalog(client, scope, signal, { namespace, name });
		available();
		const file = files[0];
		if (!file) return { markdown: `## ${text(title)}\n\nXC could not find this OpenAPI file.` };
		const latest = latestOpenApiVersion(file.versions);
		const usage = await readWaapUsage(client, scope, { kind: "openapi", file }, checkCurrent, signal);
		available();
		const viewNamespace = route.scope.kind === "namespace" ? (collectionNamespace ?? namespace) : namespace;
		const viewRoute = viewNamespace === "shared" ? consoleInventoryRoute(WAAP_INVENTORY_ROUTES.sharedFiles) : route;
		return report(
			[
				`## ${collectionTitle(viewRoute, viewNamespace)}`,
				latest ? `Latest version · ${text(latest.version)}` : "XC did not identify a single latest version.",
				"### Versions",
				inventoryDocumentTable(
					["Version", "Created", "Description"],
					file.versions.map(version => [text(version.version), text(version.created), text(version.description)]),
				),
				renderUsage(usage, document),
			],
			"OpenAPI File",
			{
				versions: `XC verified ${file.versions.length} file ${file.versions.length === 1 ? "version" : "versions"}.`,
				latest: latest ? "XC identified the latest version." : "XC could not identify a single latest version.",
				usage: usageFact(usage.matches.length),
			},
			usage.incomplete ? partialUsage : "",
		);
	}
	const path = inventoryResourceType(route);
	if (path !== APP_FIREWALL_PATH && path !== RATE_LIMITER_POLICY_PATH) return;
	const response = await client.readConsoleInventoryObject(route.id, namespace, name, signal);
	available();
	const object = namedInventoryItem(response, scope, name);
	if (!object) return { markdown: `## ${text(title)}\n\nXC could not find this resource.` };
	const heading = `## ${
		path === APP_FIREWALL_PATH && namespace === "shared"
			? collectionTitle(consoleInventoryRoute(WAAP_INVENTORY_ROUTES.sharedAppFirewall), namespace)
			: link(title, response.path, response.body, undefined, true)
	}`;
	if (path === RATE_LIMITER_POLICY_PATH) {
		const rules = object.spec.rules;
		const server = policyServerMatch(object.spec);
		return report(
			[heading, ...rateLimiterSummary(object.spec, namespace, text), "### Used by", rateLimiterUsage],
			"Rate Limiter Policy",
			{
				rules: Array.isArray(rules)
					? `XC reported ${rules.length} ordered rule ${rules.length === 1 ? "entry" : "entries"}.`
					: "XC did not report the policy rules.",
				match: server
					? `Configured server match is ${server[0].toLowerCase()}.`
					: "XC did not return a single server match.",
			},
			rateLimiterUsage,
		);
	}
	const usage = await readWaapUsage(client, scope, { kind: APP_FIREWALL_PATH, profile: object }, checkCurrent, signal);
	available();
	const mode = enforcementMode(object.spec);
	return report(
		[heading, firewallSummary(object.spec, text), renderUsage(usage, document)],
		"App Firewall",
		{
			enforcement: mode
				? `Configured enforcement mode is ${mode.toLowerCase()}.`
				: "XC did not return a single enforcement mode.",
			usage: usageFact(usage.matches.length),
		},
		usage.incomplete ? partialUsage : "",
	);
}
