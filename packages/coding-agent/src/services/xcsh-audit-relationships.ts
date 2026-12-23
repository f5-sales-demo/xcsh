import { apiFields, parseApiJson } from "../tools/xcsh-api-presentation";
import type { AuditChange, AuditRead, AuditResource } from "./xcsh-audit-history";

type Reference = AuditResource & { uid?: string };
type Link = {
	resource: AuditResource;
	via: AuditResource;
	evidence: "recorded configuration" | "current configuration";
	time: string;
	event?: string;
	requestId?: string;
};
type Receipt = { path: string; status: number; requestId?: string };
type Edge = Omit<Link, "resource" | "via"> & { a: AuditResource; b: Reference };

const RESOURCE_LIMIT = 5;
const RESOURCE_NAME = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const collections = new Map([
	["http_loadbalancer", "http_loadbalancers"],
	["origin_pool", "origin_pools"],
]);

function key(resource: AuditResource) {
	return `${resource.kind}/${resource.name}`;
}

function array(value: unknown) {
	return Array.isArray(value) ? value : [];
}

function references(spec: Record<string, unknown>, kind: string, namespace: string): Reference[] {
	const result: Reference[] = [];
	const add = (kind: string, ref: unknown) => {
		const value = apiFields(ref);
		if (value?.namespace === namespace && typeof value.name === "string" && RESOURCE_NAME.test(value.name)) {
			result.push({
				kind,
				name: value.name,
				uid: typeof value.uid === "string" && value.uid ? value.uid : undefined,
			});
		}
	};
	const pools = (entries: unknown) => {
		for (const entry of array(entries)) add("origin_pool", apiFields(entry)?.pool);
	};
	if (kind === "origin_pool") {
		for (const entry of array(spec.healthcheck)) add("healthcheck", entry);
	}
	if (kind === "http_loadbalancer") {
		add("app_firewall", spec.app_firewall);
		pools(spec.default_route_pools);
		for (const route of array(spec.routes)) {
			const simple = apiFields(apiFields(route)?.simple_route);
			if (!simple) continue;
			pools(simple.origin_pools);
			add("app_firewall", apiFields(simple.advanced_options)?.app_firewall);
		}
	}
	return result;
}

/** Only use a complete, parseable before/after side as evidence of recorded references. */
export function auditRecordedReferences(
	diff: string | undefined,
	resource: AuditResource,
	namespace: string,
	operation: string,
): Reference[] {
	if (!diff || diff.length > 256_000 || !collections.has(resource.kind)) return [];
	const deletion = /^delete$/i.test(operation);
	const lines = diff.split("\n");
	const start = lines.findIndex(line => line.startsWith("@@"));
	if (start === -1 || !/^@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@/.test(lines[start]!)) return [];
	const coordinates = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(lines[start]!);
	if (coordinates?.[deletion ? 1 : 2] !== "1" || lines.slice(start + 1).some(line => line.startsWith("@@"))) return [];
	const opposite = deletion ? "+" : "-";
	const text = lines
		.slice(start + 1)
		.filter(line => line && !line.startsWith(opposite))
		.map(line => line.slice(1));
	const parsed = apiFields(parseApiJson(text.join("\n")));
	const spec = apiFields(parsed?.spec) ?? parsed;
	return spec ? references(spec, resource.kind, namespace) : [];
}

export async function readAuditRelationships(
	namespace: string,
	anchor: AuditChange & { resource: AuditResource },
	events: AuditChange[],
	others: AuditChange[],
	recorded: ReadonlyMap<string, Reference[]>,
	read: AuditRead,
) {
	const resources = new Map<string, AuditChange & { resource: AuditResource }>();
	resources.set(key(anchor.resource), anchor);
	for (const event of [...others, ...events]) {
		if (event.resource && !resources.has(key(event.resource))) {
			resources.set(key(event.resource), { ...event, resource: event.resource });
		}
	}
	const eligible = [...resources.values()].filter(event => collections.has(event.resource.kind));
	const edges: Edge[] = [];
	const reads: Receipt[] = [];
	const add = (resource: AuditResource, refs: Reference[], evidence: Omit<Edge, "a" | "b">) => {
		for (const ref of refs) {
			const event = resources.get(key(ref));
			if (!event || (ref.uid && event.objectId && ref.uid !== event.objectId)) continue;
			edges.push({ ...evidence, a: resource, b: ref });
		}
	};
	for (const event of [anchor, ...events]) {
		if (!event.resource || !event.time || event.outcome !== "successful") continue;
		const selected = resources.get(key(event.resource));
		if (event.objectId && selected?.objectId && event.objectId !== selected.objectId) continue;
		add(event.resource, recorded.get(event.reference) ?? [], {
			evidence: "recorded configuration",
			time: event.time,
			event: event.reference,
		});
	}
	for (const { resource, objectId } of eligible.slice(0, RESOURCE_LIMIT + 1)) {
		const path = `/api/config/namespaces/${namespace}/${collections.get(resource.kind)}/${resource.name}`;
		const result = await read("GET", path);
		const requestId = result.details?.requestId;
		reads.push({ path, status: result.status, requestId });
		if (result.status === 429) break;
		const metadata = apiFields(result.body?.metadata);
		const systemMetadata = apiFields(result.body?.system_metadata);
		const spec = apiFields(result.body?.spec);
		const uid = systemMetadata?.uid ?? result.body?.uid;
		if (result.status !== 200 || metadata?.namespace !== namespace || metadata.name !== resource.name || !spec)
			continue;
		if (objectId && typeof uid === "string" && uid && uid !== objectId) continue;
		add(resource, references(spec, resource.kind, namespace), {
			evidence: "current configuration",
			time: new Date().toISOString(),
			requestId,
		});
	}

	const links: Link[] = [];
	const reached = new Set([key(anchor.resource)]);
	while (links.length < RESOURCE_LIMIT) {
		const edge = edges.find(({ a, b }) => reached.has(key(a)) !== reached.has(key(b)));
		if (!edge) break;
		const { a, b, ...evidence } = edge;
		const [via, target] = reached.has(key(a)) ? [a, b] : [b, a];
		reached.add(key(target));
		links.push({
			...evidence,
			via: { kind: via.kind, name: via.name },
			resource: { kind: target.kind, name: target.name },
		});
	}
	return {
		links,
		reads,
		...(eligible.length > RESOURCE_LIMIT + 1 ||
		edges.some(({ a, b }) => reached.has(key(a)) !== reached.has(key(b))) ||
		reads.some(receipt => receipt.status !== 200)
			? { limited: true }
			: {}),
	};
}
