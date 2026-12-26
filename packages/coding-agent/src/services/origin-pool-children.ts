import type { ConsoleContext } from "../internal-urls/console-links";
import type { InventoryResourceDocument } from "../modes/components/artifact-destination";
import { apiFields } from "../tools/xcsh-api-presentation";
import {
	type InventorySubject,
	inventoryTenantMatches,
	namedInventoryItem,
	scopedInventoryCollection,
	scopedInventoryItem,
} from "./console-inventory";
import {
	ENDPOINT_HEALTH_CHECK_ROUTE,
	HEALTH_CHECK_COLLECTION_PATH,
	healthCheckProbeFields,
} from "./health-check-inventory";
import { isInventoryObjectName } from "./http-load-balancer-inventory";
import {
	type InventoryDocumentText,
	inventoryResourceDocument,
	joinInventorySections as join,
	inventoryDocumentTable as table,
	type InventoryValueRows as ValueRows,
	inventoryValuesTable as valuesTable,
} from "./inventory-resource-document";
import { ORIGIN_POOL_COLLECTION_PATH } from "./origin-pool-inventory";
import type { XCSHApiClient } from "./xcsh-api-client";
import { isNamespaceName } from "./xcsh-namespace";

type Client = Pick<
	XCSHApiClient,
	"readOriginPoolInventoryObject" | "readOriginPoolChildCollection" | "readGuidanceObject"
>;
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

type Value = string | undefined;
type Detail = { spec: Fields; status: unknown; label: string };
type CheckSettings = { label: string; fields: ValueRows };
type ReportedStatus = { fields: ValueRows; diagnostics: string };

export async function readOriginPoolChildren(
	client: Client,
	name: string,
	namespace: string,
	subject: InventorySubject,
	checkCurrent: () => void,
	signal: AbortSignal,
	inventoryPort?: string,
	console?: ConsoleContext,
): Promise<InventoryResourceDocument> {
	const available = () => {
		checkCurrent();
		signal.throwIfAborted();
	};
	const {
		text: readText,
		link: resourceLabel,
		consoleLinks,
	} = inventoryResourceDocument(subject.secrets ?? [], console);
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
		return { markdown: "## Child objects\n\nThe origin pool could not be verified in this namespace." };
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
					details.set(child, {
						spec,
						status: object.item.status,
						label: resourceLabel(
							child.name,
							`/api/config/namespaces/${namespace}/${child.kind}/${child.name}`,
							response.body,
						),
					});
			}),
		);
	}
	available();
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
	const settings = new Map<string, Promise<CheckSettings | undefined>>();
	const settingsSignal = AbortSignal.any([signal, AbortSignal.timeout(5000)]);
	const loadSettings = (key: string) => {
		const prior = settings.get(key);
		if (prior) return prior;
		if (settings.size >= readConcurrency || settingsSignal.aborted) return;
		const [checkNamespace, check] = key.includes("/") ? key.split("/") : [namespace, key];
		if (!checkNamespace || !isNamespaceName(checkNamespace) || !isInventoryObjectName(check)) return;
		const path = `${HEALTH_CHECK_COLLECTION_PATH.replace("{namespace}", checkNamespace)}/${check}`;
		const next = client
			.readGuidanceObject(path, settingsSignal)
			.then(response => {
				const object = namedInventoryItem(response, { ...scope, namespace: checkNamespace }, check);
				if (!object) return;
				return {
					label: resourceLabel(key, path, response.body, ENDPOINT_HEALTH_CHECK_ROUTE),
					fields: healthCheckProbeFields(object.spec, readText),
				};
			})
			.catch(() => undefined);
		settings.set(key, next);
		return next;
	};
	const sections = await Promise.all(
		lists.map(async (list, index) => {
			const kind = childKinds[index]!;
			const title = `${kindLabel[kind]}s`;
			const heading = `### ${title}`;
			if (list.status === "rejected") return join([heading, "XC could not read this collection."]);
			const { children, partial } = list.value;
			if (!children.length && !partial) return "";
			const documents = await Promise.all(
				children.map(async child => {
					const detail = details.get(child);
					const name = detail?.label ?? readText(child.name);
					if (!detail)
						return {
							name,
							markdown: valuesTable([
								["Name", name],
								["Details", "XC could not verify the current child identity."],
							]),
						};
					const status = await reportedStatus(
						kind,
						detail,
						readText,
						scope,
						configuredChecks.get(child),
						loadSettings,
					);
					const configuration = kind === "endpoints" ? endpointSettings(detail.spec, readText, inventoryPort) : [];
					const fields = [...configuration, ...(status?.fields ?? [])];
					const diagnostics = status?.diagnostics ?? "";
					return {
						name,
						markdown:
							fields.some(([, value]) => value) || diagnostics
								? join([valuesTable([["Name", name], ...fields]), diagnostics])
								: "",
					};
				}),
			);
			const reports = documents.map(document => document.markdown).filter(Boolean);
			const names = documents.filter(document => !document.markdown).map(document => [document.name]);
			const namesTable = names.length ? table([reports.length ? "Name" : title], names) : "";
			return join([
				reports.length || !namesTable ? heading : "",
				...reports,
				namesTable,
				partial ? "Partial coverage. Some child objects could not be verified or exceeded the display limit." : "",
			]);
		}),
	);
	available();
	const heading = resourceLabel(
		`Child objects · ${namespace}`,
		`${ORIGIN_POOL_COLLECTION_PATH.replace("{namespace}", namespace)}/${name}`,
		response.body,
	);
	return {
		markdown: join([`## ${heading}`, ...sections]),
		consoleLinks,
	};
}

function address(value: unknown, text: InventoryDocumentText) {
	const addr = apiFields(value);
	return text(apiFields(addr?.ipv4 ?? addr?.ipv6)?.addr ?? addr?.addr ?? value);
}

function endpointAddress(spec: Fields, text: InventoryDocumentText) {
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

function endpointSettings(spec: Fields, text: InventoryDocumentText, inventoryPort?: string): ValueRows {
	const port = spec.port ? text(spec.port) : undefined;
	const healthCheckPort = spec.health_check_port ? text(spec.health_check_port) : undefined;
	return [
		["Address", endpointAddress(spec, text)],
		["Port", port === inventoryPort ? undefined : port],
		["Protocol", text(spec.protocol)],
		["Health check port", healthCheckPort === port ? undefined : healthCheckPort],
	];
}

function failureDetails(check: Fields, text: InventoryDocumentText) {
	const describe = (value: unknown) =>
		typeof value === "string" && /^health_check_time(?:d)?_out$/i.test(value.trim())
			? "Health check timed out"
			: text(value);
	const reason = describe(check.health_status_failure_reason);
	const detail = describe(check.health_status_failure_details);
	if (detail && reason?.toLowerCase() === detail.toLowerCase()) return detail;
	return [detail, reason].filter(Boolean).join(" · ") || undefined;
}

function checkResult(value: string | undefined) {
	if (value === "Healthy" || value === "Up") return "Passing";
	if (value === "Unhealthy" || value === "Down") return "Failing";
	return value;
}

async function reportedStatus(
	kind: Kind,
	{ spec, status }: Detail,
	text: InventoryDocumentText,
	scope: InventorySubject,
	configuredChecks: ReadonlySet<string> = new Set(),
	loadSettings: (key: string) => Promise<CheckSettings | undefined> | undefined,
): Promise<ReportedStatus | undefined> {
	const reports = objectList(status);
	if (!reports.length) return;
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
	const configuredAddress = kind === "endpoints" ? endpointAddress(spec, text) : undefined;
	const configuredPort = kind === "endpoints" && spec.port ? text(spec.port) : undefined;
	const rows: SiteStatus[] = [];
	let hasReportedValue = false;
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
			const port = version.discovered_port ? text(version.discovered_port) : undefined;
			const destination = [
				target !== configuredAddress ? target : undefined,
				port && port !== configuredPort ? `port ${port}` : undefined,
			]
				.filter(Boolean)
				.join(" · ");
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
					reason: result === "Passing" ? undefined : failureDetails(check, text),
				});
			}
			const site = text(version.site);
			const conditionText = [...new Set(conditions)].join(" · ");
			const reportedValue = Boolean(
				health || destination || conditionText || checks.some(check => check.result || check.reason),
			);
			if (!site && !reportedValue) continue;
			hasReportedValue ||= reportedValue;
			rows.push({
				site,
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
				fields: [health, destination, conditionText, stale ? "Stale" : undefined],
			});
		}
		if (limited) break;
	}

	const statusLimit = `Site status is limited to the first ${siteLimit} entries.`;
	if (!hasReportedValue) return limited ? { fields: [], diagnostics: statusLimit } : undefined;

	const failingChecks = new Set(
		rows.flatMap(row =>
			row.site && !row.stale ? row.checks.flatMap(check => (check.result === "Failing" ? [check.name] : [])) : [],
		),
	);
	const settings = new Map(
		await Promise.all([...failingChecks].map(async name => [name, await loadSettings(name)] as const)),
	);
	const checkReport =
		kind === "endpoints" ? healthChecksBySite(rows, configuredChecks, text, limited, settings) : undefined;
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
	const hasNamedSites = rows.some(row => row.site);
	const siteRows = [...groups.values()].map(group => [[...group.sites].sort().join(", "), ...group.fields]);
	const varyingLabels = varying.map(index => labels[index]!);
	const siteTable =
		hasNamedSites && (varying.length || !checkReport?.listsSites || rows.some(row => !row.site))
			? table(["Sites", ...varyingLabels], siteRows)
			: varying.length && !hasNamedSites
				? table(
						varyingLabels,
						[...groups.values()].map(group => group.fields),
					)
				: "";
	const diagnostics = join([checkReport?.markdown ?? "", siteTable, limited ? statusLimit : ""]);
	if (!shared.length && !diagnostics) return;
	if (hasNamedSites || rows.length > 1 || limited)
		shared.unshift([hasNamedSites ? "Site reports" : "Status reports", `${rows.length}${limited ? "+" : ""}`]);
	return { fields: shared, diagnostics };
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
	text: InventoryDocumentText,
	limited: boolean,
	settings: ReadonlyMap<string, CheckSettings | undefined>,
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
		const showReason = (group: (typeof ordered)[number]) => (group.label === "Failing" ? "" : group.reason);
		const hasReason = ordered.some(showReason);
		const uniform = ordered.length === 1 && !limited && rows.every(row => row.site);
		const useSharedSites = uniform && checks.size > 1;
		listsSites ||= !useSharedSites;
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
			`##### ${settings.get(name)?.label ?? text(name)}`,
			valuesTable(settings.get(name)?.fields ?? []),
			summary,
			table(
				undefined,
				ordered.map(group => {
					const sites = useSharedSites ? "All reporting sites" : group.sites.sort().join(", ");
					return [
						uniform ? `${group.label} (${group.sites.length})` : group.label,
						group.label === "Failing" && group.reason ? `**${group.reason}** · ${sites}` : sites,
						...(hasReason ? [showReason(group)] : []),
					];
				}),
			),
		]);
	});
	return { markdown: join(["#### Health checks by site", ...sections]), listsSites };
}
