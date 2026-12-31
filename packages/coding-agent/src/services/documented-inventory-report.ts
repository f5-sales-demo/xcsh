import { isIP } from "node:net";
import type { ConsoleInventoryRoute } from "../internal-urls/console-inventory-types";
import type { ConsoleContext } from "../internal-urls/console-links";
import type { InventoryResourceDocument } from "../modes/components/artifact-destination";
import { apiFields } from "../tools/xcsh-api-presentation";
import {
	consoleInventoryLink,
	type InventorySubject,
	inventoryTenantMatches,
	namedInventoryItem,
} from "./console-inventory";
import { type DocumentedInventoryField, documentedInventoryReportContract } from "./documented-inventory-contract";
import { isInventoryObjectName } from "./http-load-balancer-inventory";
import { type AnalyzeInventory, analyzeInventoryFacts } from "./inventory-analysis";
import { inventoryResourceDocument, inventoryValuesTable, joinInventorySections } from "./inventory-resource-document";
import type { XCSHApiClient } from "./xcsh-api-client";
import { isNamespaceName } from "./xcsh-namespace";

type Scope = InventorySubject & { namespace: string };
type FieldValue = { value: string | number; summarize?: boolean; partial?: boolean };

function fieldAt(object: unknown, path: string): unknown {
	return path.split(".").reduce<unknown>((parent, key) => {
		const record = apiFields(parent);
		return record && Object.hasOwn(record, key) ? record[key] : undefined;
	}, object);
}

function reference(value: unknown, scope: Scope) {
	const ref = apiFields(value);
	if (!ref || !isInventoryObjectName(ref.name) || !inventoryTenantMatches(scope, ref.tenant)) return;
	const namespace = ref.namespace ?? scope.namespace;
	if (typeof namespace === "string" && isNamespaceName(namespace)) return `${namespace}/${ref.name}`;
}

function cidr(value: string) {
	const [address, prefix, extra] = value.split("/");
	const family = address && isIP(address);
	return !extra && family && !!prefix && /^\d{1,3}$/.test(prefix) && Number(prefix) <= (family === 4 ? 32 : 128);
}

function projectField(field: DocumentedInventoryField, value: unknown, scope: Scope): FieldValue | undefined {
	switch (field.format) {
		case "number":
			if (typeof value === "number" && Number.isFinite(value)) return { value, summarize: true };
			return;
		case "integer-string":
			if (typeof value === "string" && /^-?\d{1,20}$/.test(value)) return { value, summarize: true };
			return;
		case "boolean":
			if (typeof value === "boolean") return { value: value ? "Yes" : "No", summarize: true };
			return;
		case "enum":
			if (typeof value === "string" && field.values.includes(value)) return { value, summarize: true };
			return;
		case "count":
			if (Array.isArray(value)) return { value: value.length, summarize: true };
			return;
		case "map-count": {
			const map = apiFields(value);
			if (map) return { value: Object.keys(map).length, summarize: true };
			return;
		}
		case "duration":
			if (typeof value === "string" && /^\d{1,20}(?:\.\d{1,9})?[smhd]$/.test(value))
				return { value, summarize: true };
			return;
		case "presence":
			if (apiFields(value)) return { value: "Configured", summarize: true };
			return;
		case "name":
			if (isInventoryObjectName(value)) return { value };
			return;
		case "version":
			if (typeof value === "string" && /^[a-z0-9][a-z0-9._+-]{0,127}$/i.test(value)) return { value };
			return;
		case "display-name":
			if (typeof value === "string" && /^[a-z0-9](?:[a-z0-9 ._-]{0,178}[a-z0-9])?$/i.test(value)) return { value };
			return;
		case "ip":
			if (typeof value === "string" && isIP(value)) return { value };
			return;
		case "cidr":
			if (typeof value === "string" && cidr(value)) return { value };
			return;
		case "hostname":
			if (typeof value === "string" && /^(?:\*\.)?[a-z\d][a-z\d.-]{0,252}$/i.test(value)) return { value };
			return;
		case "timestamp":
			if (typeof value === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/.test(value))
				return { value };
			return;
		case "reference": {
			const resolved = reference(value, scope);
			if (resolved) return { value: resolved };
			return value === undefined ? undefined : { value: "Unavailable", partial: true };
		}
		case "references": {
			if (!Array.isArray(value)) return;
			const names = value.slice(0, 6).flatMap(item => reference(item, scope) ?? []);
			return {
				value: names.length ? names.join(", ") : value.length ? "Unavailable" : "None",
				partial: names.length !== value.length,
			};
		}
	}
}

export async function readDocumentedInventoryReport(
	client: XCSHApiClient,
	route: ConsoleInventoryRoute,
	name: string,
	scope: Scope,
	title: string,
	checkCurrent: () => void,
	signal: AbortSignal,
	console?: ConsoleContext,
	analyze?: AnalyzeInventory,
): Promise<InventoryResourceDocument | undefined> {
	const contract = documentedInventoryReportContract(route);
	if (!contract) return;
	const available = () => {
		checkCurrent();
		signal.throwIfAborted();
	};
	available();
	const response = await client.readConsoleInventoryObject(route.id, scope.namespace, name, signal);
	available();
	const object = namedInventoryItem(response, scope, name);
	const secrets = scope.secrets ?? [];
	const { text, link, consoleLinks } = inventoryResourceDocument(secrets, console);
	if (!object) return { markdown: `## ${text(title)}\n\nXC could not find this resource.` };

	const detailRoute = (console && contract.consoleDetailRoutes?.[console.mode]) ?? route.detailRoute;
	const heading = detailRoute ? link(title, response.path, response.body, detailRoute) : text(title);
	const collection = consoleLinks.size ? undefined : consoleInventoryLink(console, route, scope.namespace)?.url;
	if (collection && !secrets.some(secret => secret && collection.includes(secret))) consoleLinks.add(collection);
	const projected = contract.fields.flatMap(field => {
		const value = projectField(field, fieldAt(object.item, field.path), scope);
		const display = value && text(value.value);
		return value && display ? [{ label: field.label, display, ...value }] : [];
	});
	const fields = projected.map(({ label, display }) => [label, display] as const);
	const coverage = projected.some(field => field.partial)
		? "Some configured references are unavailable or exceed the display limit."
		: fields.length
			? "Values reflect the named configuration returned by XC."
			: "XC did not return verified settings for this report.";
	const facts = Object.fromEntries(
		projected
			.filter(field => field.summarize)
			.slice(0, 3)
			.map(({ label, display }, index) => [`setting${index + 1}`, `${label} · ${display}`]),
	);
	if (fields.length && !Object.keys(facts).length) {
		const verified = projected.filter(field => !field.partial).length;
		facts.settings = verified
			? `XC verified ${verified} configured field${verified === 1 ? "" : "s"}.`
			: "The configured reference identities could not be fully verified.";
	}
	return {
		markdown: joinInventorySections([
			`## ${collection && consoleLinks.has(collection) ? `[${text(title)}](<${collection}>)` : heading}`,
			fields.length ? "### Resource configuration" : "",
			inventoryValuesTable(fields),
			coverage,
		]),
		consoleLinks,
		...(analyze &&
			fields.length > 0 && {
				analyze: analysisSignal =>
					analyzeInventoryFacts(route.label, facts, coverage, analyze, checkCurrent, analysisSignal),
			}),
	};
}
