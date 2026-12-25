import { apiFields, displayApiText, safeApiText } from "../tools/xcsh-api-presentation";
import {
	type InventorySubject,
	inventoryTenantMatches,
	scopedInventoryCollection,
	scopedInventoryItem,
} from "./console-inventory";
import { isInventoryObjectName } from "./http-load-balancer-inventory";
import type { XCSHApiClient } from "./xcsh-api-client";
import { isNamespaceName } from "./xcsh-namespace";

type Client = Pick<XCSHApiClient, "readOriginPoolInventoryObject" | "readOriginPoolChildCollection">;
type Kind = "endpoints" | "clusters";
type Child = { kind: Kind; name: string; uid: string };
type Pool = { name: string; uid: string; namespace: string };
type Fields = Record<string, unknown>;

const childKinds = ["endpoints", "clusters"] as const;
const childLimit = 32;
const readConcurrency = 4;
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

function projectText(secrets: readonly string[]) {
	return (value: unknown): string | undefined => {
		if (typeof value !== "string" && typeof value !== "number") return;
		let text = String(value);
		for (const secret of secrets) if (secret) text = text.replaceAll(secret, "[Redacted]");
		return displayApiText(safeApiText(text), 180).replace(/[\\`*_{}[\]()<>#!|~]/gu, "\\$&") || undefined;
	};
}

type Value = string | undefined;
type Detail = { spec: Fields; status: unknown };

function table(headers: readonly string[], rows: readonly (readonly Value[])[]): string {
	const row = (cells: readonly Value[]) => `| ${cells.map(cell => cell || "—").join(" | ")} |`;
	return [row(headers), row(headers.map(() => "---")), ...rows.map(row)].join("\n");
}

function valuesTable(fields: readonly (readonly [string, Value])[], first = "Setting", second = "Value") {
	const populated = fields.filter(([, value]) => value);
	return populated.length ? table([first, second], populated) : "";
}

const join = (parts: readonly string[]) => parts.filter(Boolean).join("\n\n");

export async function readOriginPoolChildren(
	client: Client,
	name: string,
	namespace: string,
	subject: InventorySubject,
	checkCurrent: () => void,
	signal: AbortSignal,
): Promise<string> {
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
		return "## Child objects\n\nThe origin pool could not be verified in this namespace.";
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
	const details = new Map<Child, Detail>();
	const detailSignal = AbortSignal.any([signal, AbortSignal.timeout(12000)]);
	for (let offset = 0; offset < siblings.length && !detailSignal.aborted; offset += readConcurrency) {
		available();
		await Promise.allSettled(
			siblings.slice(offset, offset + readConcurrency).map(async child => {
				const response = await client.readOriginPoolChildCollection(
					child.kind,
					namespace,
					child.name,
					detailSignal,
				);
				available();
				const object = scopedInventoryItem(response.body, scope);
				const spec = apiFields(object?.item.spec);
				if (
					response.status === 200 &&
					!response.invalidBody &&
					object?.name === child.name &&
					object.metadata?.namespace === namespace &&
					object.systemMetadata?.uid === child.uid &&
					owns(object.systemMetadata?.owner_view, pool) &&
					spec
				)
					details.set(child, { spec, status: object.item.status });
			}),
		);
	}
	available();
	const sections = childKinds.map((kind, index) => {
		const list = lists[index]!;
		const heading = `### ${kindLabel[kind]}s`;
		if (list.status === "rejected") return join([heading, "XC could not read this collection."]);
		const { children, partial } = list.value;
		return join([
			heading,
			...children.map(child =>
				join([
					`#### ${readText(child.name)}`,
					details.has(child)
						? settingsTable(child, details.get(child)!.spec, scope, siblings, readText)
						: "Configuration unavailable. XC could not verify the current child identity.",
				]),
			),
			!children.length && !partial ? "No child objects returned." : "",
			partial ? "Partial coverage. Some child objects could not be verified or exceeded the display limit." : "",
		]);
	});
	const configuredChecks = new Map<Child, Set<string>>();
	for (const [child, detail] of details) {
		if (child.kind !== "clusters") continue;
		const names = objectList(detail.spec.health_checks).flatMap(ref => checkName(ref, scope) ?? []);
		for (const ref of objectList(detail.spec.endpoints)) {
			const endpoint = verifiedEndpoint(ref, scope, siblings);
			if (!endpoint) continue;
			const checks = configuredChecks.get(endpoint) ?? new Set<string>();
			for (const name of names) checks.add(name);
			configuredChecks.set(endpoint, checks);
		}
	}
	const statuses = siblings.flatMap(child => {
		const detail = details.get(child);
		if (!detail) return [];
		return [reportedStatus(child, detail, readText, siblings.length, scope, configuredChecks.get(child))];
	});
	return join([
		"## Child objects",
		readText(namespace) ?? "",
		...sections,
		...(statuses.length ? ["### Reported status", ...statuses] : []),
	]);
}

function address(value: unknown, text: ReturnType<typeof projectText>) {
	const addr = apiFields(value);
	return text(apiFields(addr?.ipv4 ?? addr?.ipv6)?.addr ?? addr?.addr ?? value);
}

function endpointAddress(spec: Fields, text: ReturnType<typeof projectText>) {
	return address(spec.ip ?? spec.hostname ?? spec.dns_name, text);
}

function checkName(ref: Fields | undefined, scope: InventorySubject): string | undefined {
	const namespace = ref?.namespace || scope.namespace;
	if (
		!isInventoryObjectName(ref?.name) ||
		typeof namespace !== "string" ||
		!isNamespaceName(namespace) ||
		!inventoryTenantMatches(scope, ref?.tenant || undefined)
	)
		return;
	return namespace === scope.namespace ? ref.name : `${namespace}/${ref.name}`;
}

function verifiedEndpoint(ref: Fields, scope: InventorySubject, siblings: readonly Child[]) {
	if (ref.kind !== "endpoint" || ref.namespace !== scope.namespace || !inventoryTenantMatches(scope, ref.tenant))
		return;
	return siblings.find(
		candidate =>
			candidate.kind === "endpoints" &&
			candidate.name === ref.name &&
			(ref.uid == null || ref.uid === "" || candidate.uid === ref.uid),
	);
}

function settingsTable(
	child: Child,
	spec: Fields,
	subject: InventorySubject,
	siblings: readonly Child[],
	text: ReturnType<typeof projectText>,
) {
	if (child.kind === "endpoints")
		return (
			valuesTable([
				["Address", endpointAddress(spec, text)],
				["Port", spec.port ? text(spec.port) : undefined],
				["Protocol", text(spec.protocol)],
				[
					"Health check port",
					spec.health_check_port && spec.health_check_port !== spec.port
						? text(spec.health_check_port)
						: undefined,
				],
			]) || "No configuration fields returned."
		);

	const endpoints = objectList(spec.endpoints).flatMap(ref => {
		if (
			!isInventoryObjectName(ref.name) ||
			typeof ref.namespace !== "string" ||
			!inventoryTenantMatches(subject, ref.tenant) ||
			ref.kind !== "endpoint"
		)
			return [];
		const verified = verifiedEndpoint(ref, subject, siblings);
		const name = text(ref.namespace === subject.namespace ? ref.name : `${ref.namespace}/${ref.name}`);
		return name ? [verified ? name : `${name} (ownership unavailable)`] : [];
	});
	const healthChecks = objectList(spec.health_checks).flatMap(ref => text(checkName(ref, subject)) ?? []);
	const duration = (value: unknown) => (typeof value === "number" && value > 0 ? `${value} ms` : undefined);
	return (
		valuesTable([
			["Endpoints", [...new Set(endpoints)].join(", ")],
			["Health checks", [...new Set(healthChecks)].join(", ")],
			["Load-balancing algorithm", text(spec.loadbalancer_algorithm)],
			["Endpoint selection", text(spec.endpoint_selection)],
			[
				"TLS",
				Object.hasOwn(spec, "tls_parameters")
					? apiFields(spec.tls_parameters)
						? "Configured"
						: "Disabled"
					: undefined,
			],
			["Connection timeout", duration(spec.connection_timeout)],
			["HTTP idle timeout", duration(spec.http_idle_timeout)],
		]) || "No configuration fields returned."
	);
}

function checkResult(value: string | undefined) {
	if (value === "Healthy" || value === "Up") return "Passing";
	if (value === "Unhealthy" || value === "Down") return "Failing";
	return value;
}

function reportedStatus(
	child: Child,
	{ spec, status }: Detail,
	text: ReturnType<typeof projectText>,
	childCount: number,
	scope: InventorySubject,
	configuredChecks: ReadonlySet<string> = new Set(),
) {
	const reports = objectList(status);
	const heading = childCount > 2 ? `#### ${text(child.name)}` : `#### ${kindLabel[child.kind]}`;
	if (!reports.length)
		return join([
			heading,
			Array.isArray(status) && !status.length
				? "No status reports returned."
				: "XC did not provide a usable status result.",
		]);
	const healthText = (value: unknown) => {
		switch (value) {
			case "HEALTHY":
				return "Healthy";
			case "UNHEALTHY":
				return "Unhealthy";
			case "HEALTH_UP":
				return "Up";
			case "HEALTH_DOWN":
				return "Down";
			default:
				return text(value);
		}
	};
	let latestCheckUpdate = 0;
	const configuredAddress = child.kind === "endpoints" ? endpointAddress(spec, text) : undefined;
	const rows: SiteStatus[] = [];
	let limited = false;
	for (const report of reports) {
		const versions = objectList(report.ver_status);
		const conditions = objectList(report.conditions).flatMap(condition => {
			const label = text(condition.type);
			const value = text(condition.status);
			const reason = text(condition.reason);
			return label && value ? [`${label} ${value}${reason ? ` (${reason})` : ""}`] : [];
		});
		const stale = apiFields(report.metadata)?.vtrp_stale === true;
		for (const version of versions.length ? versions : [{}]) {
			if (rows.length >= siteLimit) {
				limited = true;
				break;
			}
			const rawHealth = Object.values(apiFields(version.health_status) ?? {})
				.map(healthText)
				.filter(Boolean);
			const health = [...new Set(rawHealth)].join(" / ");
			const target = address(version.discovered_ip, text);
			const differentTarget =
				(target && target !== configuredAddress) ||
				(version.discovered_port && version.discovered_port !== spec.port);
			const port = version.discovered_port ? text(version.discovered_port) : undefined;
			const destination = differentTarget ? [target, port && `port ${port}`].filter(Boolean).join(" · ") : undefined;
			const checks: SiteCheck[] = [];
			const returnedChecks = objectList(version.health_check_details);
			for (const check of returnedChecks.slice(0, 25)) {
				const name = checkName(apiFields(check.health_check), scope);
				if (!name) continue;
				const result = checkResult(healthText(check.health_status));
				const checkUpdate =
					typeof check.health_status_update_time === "string" ? Date.parse(check.health_status_update_time) : NaN;
				if (!stale && checkUpdate > latestCheckUpdate) latestCheckUpdate = checkUpdate;
				checks.push({
					name,
					result,
					reason: result === "Passing" ? undefined : text(check.health_status_failure_reason),
				});
			}
			rows.push({
				site: text(version.site),
				stale,
				checks,
				checksPartial: returnedChecks.length > 25,
				overviewCovered:
					!health ||
					(Boolean(version.site) &&
						JSON.stringify(rawHealth.map(checkResult).sort()) ===
							JSON.stringify(
								checks
									.map(check => check.result)
									.filter(Boolean)
									.sort(),
							)),
				fields: [health, destination, [...new Set(conditions)].join(" · "), stale ? "Stale" : undefined],
			});
		}
		if (limited) break;
	}

	const checkReport =
		child.kind === "endpoints" ? healthChecksBySite(rows, configuredChecks, text, limited) : undefined;
	if (checkReport && rows.every(row => row.overviewCovered)) {
		for (const row of rows) row.fields[0] = undefined;
	}
	const labels = ["Health", "Discovered destination", "Conditions", "Report freshness"];
	const shared: [string, Value][] = [];
	const varying: number[] = [];
	for (const [index, label] of labels.entries()) {
		const first = rows[0]?.fields[index];
		if (first && rows.every(row => row.fields[index] === first)) shared.push([label, first]);
		else if (rows.some(row => row.fields[index])) varying.push(index);
	}
	if (latestCheckUpdate) shared.push(["Latest check update", new Date(latestCheckUpdate).toISOString()]);
	const groups = new Map<string, { sites: Set<string>; fields: Value[] }>();
	for (const row of rows) {
		const fields = varying.map(index => row.fields[index]);
		const key = JSON.stringify(fields);
		const group = groups.get(key) ?? { sites: new Set<string>(), fields };
		group.sites.add(row.site ?? "Site unavailable");
		groups.set(key, group);
	}
	const siteRows = [...groups.values()].map(group => [[...group.sites].sort().join(", "), ...group.fields]);
	return join([
		heading,
		`${rows.length}${limited ? "+" : ""} ${rows.some(row => row.site) ? "site report" : "status report"}${rows.length === 1 ? "" : "s"}`,
		valuesTable(shared, "Status field", "Reported value"),
		checkReport?.markdown ?? "",
		varying.length || !checkReport?.listsSites || rows.some(row => !row.site)
			? table(["Sites", ...varying.map(index => labels[index]!)], siteRows)
			: "",
		...(limited ? [`Site status is limited to the first ${siteLimit} entries.`] : []),
	]);
}

type SiteCheck = { name: string; result?: string; reason?: string };
type SiteStatus = {
	site?: string;
	stale: boolean;
	checks: SiteCheck[];
	checksPartial: boolean;
	overviewCovered: boolean;
	fields: Value[];
};

function healthChecksBySite(
	rows: readonly SiteStatus[],
	configured: ReadonlySet<string>,
	text: ReturnType<typeof projectText>,
	limited: boolean,
) {
	const sites = new Map<string, SiteStatus[]>();
	const checks = new Set(configured);
	for (const row of rows) {
		if (!row.site) continue;
		for (const check of row.checks) checks.add(check.name);
		const site = row.site;
		const existing = sites.get(site);
		if (existing) existing.push(row);
		else sites.set(site, [row]);
	}
	if (!checks.size || !sites.size) return;

	let listsSites = false;
	const sections = [...checks].sort().map(name => {
		const groups = new Map<string, { label: string; reason: string; sites: string[] }>();
		for (const [site, reports] of sites) {
			const fresh = reports.filter(report => !report.stale);
			const relevant = (fresh.length ? fresh : reports).flatMap(report =>
				report.checks.filter(check => check.name === name),
			);
			const results = [...new Set(relevant.flatMap(check => check.result ?? []))].sort();
			const reasons = [...new Set(relevant.flatMap(check => check.reason ?? []))].sort();
			let label = results[0] ?? (fresh.some(report => report.checksPartial) ? "Result unavailable" : "No result");
			if (results.length > 1) label = `Conflicting results · ${results.join(" / ")}`;
			if (!fresh.length) {
				if (results.length) reasons.unshift(`Last reported ${results.join(" / ")}`);
				label = "Stale";
			}
			const reason = reasons.join(" · ");
			const key = JSON.stringify([label, reason]);
			const group = groups.get(key) ?? { label, reason, sites: [] };
			group.sites.push(site);
			groups.set(key, group);
		}

		const ordered = [...groups.values()].sort(
			(a, b) =>
				Number(a.label === "Passing") - Number(b.label === "Passing") ||
				a.label.localeCompare(b.label) ||
				a.reason.localeCompare(b.reason),
		);
		const hasReason = ordered.some(group => group.reason);
		const uniform = ordered.length === 1 && !limited && rows.every(row => row.site);
		listsSites ||= !uniform;
		const counts = new Map<string, number>();
		for (const group of ordered) {
			const label = group.label.startsWith("Conflicting results")
				? "conflicting"
				: group.label === "No result"
					? "without results"
					: group.label.toLowerCase();
			counts.set(label, (counts.get(label) ?? 0) + group.sites.length);
		}
		const summary = uniform ? "" : [...counts].map(([label, count]) => `${count} ${label}`).join(" · ");
		return join([
			`##### ${text(name)}`,
			summary,
			table(
				["Result", "Sites", ...(hasReason ? ["Details"] : [])],
				ordered.map(group => [
					uniform ? `${group.label} (${group.sites.length})` : group.label,
					uniform ? "All reporting sites" : group.sites.sort().join(", "),
					...(hasReason ? [group.reason] : []),
				]),
			),
		]);
	});
	return { markdown: join(["##### Health checks by site", ...sections]), listsSites };
}
