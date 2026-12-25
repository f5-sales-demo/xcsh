import { apiFields, displayApiText, safeApiText } from "../tools/xcsh-api-presentation";
import {
	type InventorySubject,
	inventoryTenantMatches,
	scopedInventoryCollection,
	scopedInventoryItem,
} from "./console-inventory";
import { isInventoryObjectName } from "./http-load-balancer-inventory";
import type { XCSHApiClient } from "./xcsh-api-client";

export type ResourceDocument = {
	markdown: string;
	links: ReadonlyMap<string, (signal: AbortSignal) => Promise<ResourceDocument>>;
};

type Client = Pick<XCSHApiClient, "readOriginPoolInventoryObject" | "readOriginPoolChildCollection">;
type Kind = "endpoints" | "clusters";
type Child = { kind: Kind; name: string; uid: string };
type Pool = { name: string; uid: string; namespace: string };
type Fields = Record<string, unknown>;

const childKinds = ["endpoints", "clusters"] as const;
const childLimit = 100;
const siteLimit = 200;
const kindLabel = { endpoints: "Endpoint", clusters: "Cluster" };

const objectList = (value: unknown): Fields[] =>
	Array.isArray(value) ? value.map(apiFields).filter((item): item is Fields => Boolean(item)) : [];
const identifier = (value: unknown): value is string =>
	typeof value === "string" && /^[a-z0-9][a-z0-9_-]{0,127}$/i.test(value);
const owns = (value: unknown, pool: Pool) => {
	const owner = apiFields(value);
	return (
		owner?.kind === "origin_pool" &&
		owner.name === pool.name &&
		owner.namespace === pool.namespace &&
		owner.uid === pool.uid
	);
};

function document(
	render: (link: (label: string, load: (signal: AbortSignal) => Promise<ResourceDocument>) => string) => string,
): ResourceDocument {
	const links = new Map<string, (signal: AbortSignal) => Promise<ResourceDocument>>();
	const markdown = render((label, load) => {
		const href = `resource:${links.size}`;
		links.set(href, load);
		return `[${label}](${href})`;
	});
	return { markdown, links };
}

function projectText(secrets: readonly string[]) {
	return (value: unknown): string | undefined => {
		if (typeof value !== "string" && typeof value !== "number") return;
		let text = String(value);
		for (const secret of secrets) if (secret) text = text.replaceAll(secret, "[Redacted]");
		return displayApiText(safeApiText(text), 180).replace(/[\\`*_{}[\]()<>#!|~]/gu, "\\$&") || undefined;
	};
}

const property = (label: string, value: string | undefined): string[] => (value ? [`- **${label}** ${value}`] : []);
const title = (text: string) => `## ${text}`;
const join = (...parts: (string | readonly string[])[]) => parts.flat().join("\n");

export async function readOriginPoolChildren(
	client: Client,
	name: string,
	namespace: string,
	subject: InventorySubject,
	checkCurrent: () => void,
	signal: AbortSignal,
): Promise<ResourceDocument> {
	const available = () => {
		checkCurrent();
		signal.throwIfAborted();
	};
	const readText = projectText(subject.secrets ?? []);
	const scope = { ...subject, namespace };
	available();
	const response = await client.readOriginPoolInventoryObject("pool", namespace, name, signal);
	available();
	const selected = scopedInventoryItem(response.body, scope);
	const uid = selected?.systemMetadata?.uid;
	if (
		response.status !== 200 ||
		response.invalidBody ||
		selected?.name !== name ||
		selected.metadata?.namespace !== namespace ||
		!identifier(uid)
	)
		return document(() => title("Child objects") + "\n\nThe origin pool could not be verified in this namespace.");
	const pool: Pool = { name, namespace, uid };
	const lists = await Promise.allSettled(
		childKinds.map(async kind => {
			const read = await client.readOriginPoolChildCollection(kind, namespace, undefined, signal);
			const { verified, incomplete } = scopedInventoryCollection(read, scope, signal, value => {
				const item = apiFields(value);
				if (!item) return true;
				const metadata = apiFields(item.system_metadata);
				const rawOwner = item.owner_view ?? metadata?.owner_view;
				const owner = apiFields(rawOwner);
				if (!owner) return rawOwner != null;
				return (
					owner.kind === "origin_pool" &&
					(owner.uid === pool.uid || (owner.name === pool.name && owner.namespace === pool.namespace))
				);
			});
			const children: Child[] = [];
			let partial = incomplete;
			for (const { item, name: childName, systemMetadata } of verified) {
				const owner = item.owner_view ?? systemMetadata?.owner_view;
				if (!owns(owner, pool)) {
					partial = true;
					continue;
				}
				const childUid = item.uid ?? systemMetadata?.uid;
				if (!isInventoryObjectName(childName) || !identifier(childUid) || children.length >= childLimit) {
					partial = true;
					continue;
				}
				children.push({ kind, name: childName, uid: childUid });
			}
			return { children: children.sort((a, b) => a.name.localeCompare(b.name)), partial };
		}),
	);
	available();
	const siblings = lists.flatMap(list => (list.status === "fulfilled" ? list.value.children : []));
	const readChild = async (child: Child, childSignal: AbortSignal): Promise<ResourceDocument> => {
		checkCurrent();
		const response = await client.readOriginPoolChildCollection(child.kind, namespace, child.name, childSignal);
		checkCurrent();
		childSignal.throwIfAborted();
		const object = scopedInventoryItem(response.body, scope);
		const spec = apiFields(object?.item.spec);
		if (
			response.status !== 200 ||
			response.invalidBody ||
			object?.name !== child.name ||
			object.metadata?.namespace !== namespace ||
			object.systemMetadata?.uid !== child.uid ||
			!owns(object.systemMetadata?.owner_view, pool) ||
			!spec
		)
			return document(
				() =>
					title(kindLabel[child.kind]) +
					"\n\nThe child object could not be verified. Open the pool again to refresh its child objects.",
			);
		return childDocument(child, spec, object.item.status, pool, scope, siblings, readText, readChild);
	};
	return document(link => {
		const sections = childKinds.flatMap((kind, index) => {
			const list = lists[index]!;
			const heading = `### ${kindLabel[kind]}s`;
			if (list.status === "rejected") return [heading, "", "XC could not read this collection.", ""];
			const { children, partial } = list.value;
			return [
				heading,
				"",
				...children.map(
					child => `- ${link(readText(child.name) ?? kindLabel[kind], signal => readChild(child, signal))}`,
				),
				...(!children.length && !partial ? ["No child objects returned."] : []),
				...(partial ? ["Partial coverage. Some child objects could not be verified."] : []),
				"",
			];
		});
		return join(title("Child objects"), "", readText(pool.name) ?? "", readText(pool.namespace) ?? "", "", sections);
	});
}

function childDocument(
	child: Child,
	spec: Fields,
	status: unknown,
	pool: Pool,
	subject: InventorySubject,
	siblings: readonly Child[],
	text: ReturnType<typeof projectText>,
	readChild: (child: Child, signal: AbortSignal) => Promise<ResourceDocument>,
): ResourceDocument {
	const isEndpoint = child.kind === "endpoints";
	const reports = objectList(status);
	const address = (value: unknown) => {
		const addr = apiFields(value);
		return text(apiFields(addr?.ipv4 ?? addr?.ipv6)?.addr ?? addr?.addr ?? value);
	};
	const localStatus = siteReports(reports, text, address);
	const reportCount = localStatus.rows.length;
	const reportLabel = localStatus.rows.some(row => row.site !== "Site unavailable") ? "site report" : "status report";
	return document(link => {
		const detail = isEndpoint
			? [
					...property("Address", address(spec.ip ?? spec.hostname ?? spec.dns_name)),
					...property("Protocol", text(spec.protocol)),
					...property("Port", spec.port ? text(spec.port) : undefined),
					...property("Health check port", spec.health_check_port ? text(spec.health_check_port) : undefined),
				]
			: [
					...property("Load-balancing algorithm", text(spec.loadbalancer_algorithm)),
					...property("Endpoint selection", text(spec.endpoint_selection)),
					...property(
						"TLS",
						Object.hasOwn(spec, "tls_parameters")
							? apiFields(spec.tls_parameters)
								? "Configured"
								: "Disabled"
							: undefined,
					),
					...property(
						"Connection timeout",
						typeof spec.connection_timeout === "number" ? `${spec.connection_timeout} ms` : undefined,
					),
					...property(
						"HTTP idle timeout",
						typeof spec.http_idle_timeout === "number" ? `${spec.http_idle_timeout} ms` : undefined,
					),
				];
		const endpointRefs = objectList(spec.endpoints).flatMap(ref => {
			if (
				!isInventoryObjectName(ref.name) ||
				typeof ref.namespace !== "string" ||
				!inventoryTenantMatches(subject, ref.tenant) ||
				ref.kind !== "endpoint"
			)
				return [];
			const endpoint = siblings.find(
				candidate =>
					candidate.kind === "endpoints" &&
					ref.namespace === pool.namespace &&
					candidate.name === ref.name &&
					(ref.uid == null || ref.uid === "" || candidate.uid === ref.uid),
			);
			const name = text(ref.name)!;
			return [
				endpoint ? `- ${link(name, signal => readChild(endpoint, signal))}` : `- ${name} · ownership unavailable`,
			];
		});
		const healthChecks = objectList(spec.health_checks).flatMap(ref => {
			const name = text(ref.name);
			return name && inventoryTenantMatches(subject, ref.tenant) ? [`- ${name}`] : [];
		});
		const summary = localStatus.groups.map(([label, count]) => `${count} ${label}`).join(" · ");
		return join(
			title(kindLabel[child.kind]),
			"",
			text(child.name) ?? "",
			text(pool.namespace) ?? "",
			"",
			detail,
			...(!isEndpoint && endpointRefs.length ? ["", "### Configured endpoints", "", endpointRefs] : []),
			...(!isEndpoint && healthChecks.length ? ["", "### Health checks", "", healthChecks] : []),
			"",
			"### Reported status",
			"",
			reportCount
				? join(
						`${reportCount}${localStatus.limited ? "+" : ""} ${reportLabel}${reportCount === 1 ? "" : "s"}${summary ? ` · ${summary}` : ""}`,
						"",
						link(`View ${reportLabel}s`, async () =>
							document(() => join(title("Reports"), "", text(child.name) ?? "", "", localStatus.lines)),
						),
					)
				: Array.isArray(status)
					? "XC returned no status reports for this child."
					: "XC did not provide a status result.",
		);
	});
}

function siteReports(
	reports: readonly Fields[],
	text: ReturnType<typeof projectText>,
	address: (value: unknown) => string | undefined,
) {
	const groups = new Map<string, number>();
	const rows: { site: string; lines: string[] }[] = [];
	const conditions = (report: Fields) =>
		objectList(report.conditions).flatMap(condition => {
			const label = text(condition.type);
			const state = text(condition.status);
			const reason = text(condition.reason);
			return label && state ? [`${label} ${state}${reason ? ` (${reason})` : ""}`] : [];
		});
	let limited = false;
	for (const report of reports) {
		const versions = objectList(report.ver_status);
		const states = conditions(report);
		const stale = apiFields(report.metadata)?.vtrp_stale === true;
		for (const version of versions.length ? versions : [{}]) {
			if (rows.length >= siteLimit) {
				limited = true;
				break;
			}
			const site = text(version.site);
			const health = [
				...new Set(
					Object.values(apiFields(version.health_status) ?? {})
						.map(text)
						.filter(Boolean),
				),
			].join(" / ");
			const checks = objectList(version.health_check_details)
				.slice(0, 25)
				.flatMap(check => {
					const name = text(apiFields(check.health_check)?.name);
					const state = text(check.health_status);
					const reason = text(check.health_status_failure_reason);
					if (!state) return [];
					const update = text(check.health_status_update_time);
					return [
						`- ${name ?? "Health check"} · ${state}${reason ? ` · ${reason}` : ""}${update ? ` · ${update}` : ""}`,
					];
				});
			const group = stale ? "stale" : health || "without a health result";
			groups.set(group, (groups.get(group) ?? 0) + 1);
			const destination = address(version.discovered_ip);
			const discoveredPort = version.discovered_port ? text(version.discovered_port) : undefined;
			rows.push({
				site: site ?? "Site unavailable",
				lines: [
					...property("Health", health || undefined),
					...property(
						"Destination",
						destination && discoveredPort ? `${destination} · port ${discoveredPort}` : destination,
					),
					...property("Conditions", states.join(" · ") || undefined),
					...(stale ? ["- Stale report"] : []),
					...checks,
				],
			});
		}
		if (limited) break;
	}
	const lines = rows
		.sort((a, b) => a.site.localeCompare(b.site))
		.flatMap(row => [`### ${row.site}`, "", ...row.lines, ""]);
	if (limited) lines.push(`Showing the first ${siteLimit} reported entries.`);
	return { rows, groups: [...groups.entries()].sort(), lines, limited };
}
