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
type FieldValue = {
	value: string | number;
	referenceCount?: number;
	unavailable?: true;
	invalidReferences?: boolean;
	truncatedReferences?: boolean;
};

const malformed = Symbol("malformed inventory setting");
const unavailable: FieldValue = { value: "Unavailable", unavailable: true };
const displayLimit = 180;
const referenceLimit = 6;

function fieldAt(object: unknown, field: DocumentedInventoryField): unknown {
	const keys = field.path.split(".");
	let current = object;
	for (const [index, key] of keys.entries()) {
		const record = apiFields(current);
		if (!record) return malformed;
		if (!Object.hasOwn(record, key)) return field.required && index === keys.length - 1 ? malformed : undefined;
		current = record[key];
	}
	return current;
}

function containsSecret(value: string, scope: Scope) {
	return scope.secrets?.some(secret => secret && value.includes(secret)) ?? false;
}

function reference(value: unknown, scope: Scope) {
	const ref = apiFields(value);
	if (!ref || !isInventoryObjectName(ref.name) || !inventoryTenantMatches(scope, ref.tenant)) return;
	const namespace = ref.namespace ?? scope.namespace;
	if (typeof namespace !== "string" || !isNamespaceName(namespace)) return;
	const name = `${namespace}/${ref.name}`;
	if (!containsSecret(name, scope)) return name;
}

function cidr(value: string) {
	const [address, prefix, extra] = value.split("/");
	const family = address && isIP(address);
	return !extra && family && !!prefix && /^\d{1,3}$/.test(prefix) && Number(prefix) <= (family === 4 ? 32 : 128);
}

function projectField(field: DocumentedInventoryField, value: unknown, scope: Scope): FieldValue | undefined {
	switch (field.format) {
		case "number":
			if (typeof value === "number" && Number.isFinite(value)) return { value };
			return;
		case "integer-string":
			if (typeof value === "string" && /^-?\d{1,20}$/.test(value)) return { value };
			return;
		case "boolean":
			if (typeof value === "boolean") return { value: value ? "Yes" : "No" };
			return;
		case "enum":
			if (typeof value === "string" && field.values.includes(value)) return { value };
			return;
		case "count":
			if (Array.isArray(value)) return { value: value.length };
			return;
		case "map-count": {
			const map = apiFields(value);
			if (map) return { value: Object.keys(map).length };
			return;
		}
		case "duration":
			if (typeof value === "string" && /^\d{1,20}(?:\.\d{1,9})?[smhd]$/.test(value)) return { value };
			return;
		case "presence":
			if (apiFields(value)) return { value: "Configured" };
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
			return resolved
				? { value: resolved, referenceCount: 1, truncatedReferences: resolved.length > displayLimit }
				: { ...unavailable, invalidReferences: true };
		}
		case "references": {
			if (!Array.isArray(value)) return;
			const checked = value.slice(0, referenceLimit);
			const names = checked.flatMap(item => reference(item, scope) ?? []);
			const joined = names.join(", ");
			const invalidReferences = names.length !== checked.length;
			return {
				value: joined || (value.length ? "Unavailable" : "None"),
				unavailable: !names.length && value.length ? true : undefined,
				referenceCount: names.length || !value.length ? names.length : undefined,
				invalidReferences,
				truncatedReferences: value.length > referenceLimit || joined.length > displayLimit,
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
	const { text, link, consoleLinks } = inventoryResourceDocument(secrets, console, displayLimit);
	if (!object) return { markdown: `## ${text(title)}\n\nXC could not find this resource.` };

	const detailRoute = (console && contract.consoleDetailRoutes?.[console.mode]) ?? route.detailRoute;
	const heading = detailRoute ? link(title, response.path, response.body, detailRoute) : text(title);
	const collection = consoleLinks.size ? undefined : consoleInventoryLink(console, route, scope.namespace)?.url;
	if (collection && !secrets.some(secret => secret && collection.includes(secret))) consoleLinks.add(collection);
	const projected = contract.fields.flatMap(field => {
		const raw = fieldAt(object.item, field);
		if (raw === undefined) return [];
		const projectedValue = projectField(field, raw, scope) ?? unavailable;
		const value = containsSecret(String(projectedValue.value), scope) ? unavailable : projectedValue;
		return [{ ...value, field, display: text(value.value)! }];
	});
	const fields = projected.map(({ field, display }) => [field.label, display] as const);
	const limitations = [
		projected.some(field => field.unavailable && !field.invalidReferences) &&
			"Some configured settings are missing or invalid.",
		projected.some(field => field.invalidReferences) && "Some configured references are unavailable.",
		projected.some(field => field.truncatedReferences) && "Some configured references exceed the display limit.",
	].filter(Boolean);
	const verifiedCount = projected.filter(field => !field.unavailable).length;
	const coverage = limitations.length
		? limitations.join(" ")
		: verifiedCount
			? "Values reflect the named configuration returned by XC."
			: "XC did not return verified settings for this report.";
	const facts = Object.fromEntries(
		projected
			.filter(({ field, unavailable }) => field.summaryPriority !== undefined && !unavailable)
			.sort((a, b) => a.field.summaryPriority! - b.field.summaryPriority!)
			.map(({ field, display, referenceCount }) => [
				`setting${field.summaryPriority}`,
				`${field.label} · ${referenceCount === undefined ? display : `${referenceCount} verified reference${referenceCount === 1 ? "" : "s"}`}`,
			]),
	);
	if (verifiedCount && !Object.keys(facts).length)
		facts.settings = `XC verified ${verifiedCount} configured field${verifiedCount === 1 ? "" : "s"}.`;

	return {
		markdown: joinInventorySections([
			`## ${collection && consoleLinks.has(collection) ? `[${text(title)}](<${collection}>)` : heading}`,
			collection && consoleLinks.has(collection) ? "Console destination · Collection" : "",
			fields.length ? "### Resource configuration" : "",
			inventoryValuesTable(fields),
			coverage,
		]),
		consoleLinks,
		...(analyze &&
			Object.keys(facts).length > 0 && {
				analyze: analysisSignal =>
					analyzeInventoryFacts(route.label, facts, coverage, analyze, checkCurrent, analysisSignal),
			}),
	};
}
