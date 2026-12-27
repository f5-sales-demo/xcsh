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
import {
	type CheckSettings,
	healthCheckReference,
	healthChecksBySite,
	objectList,
	readReportedSiteChecks,
	reportedHealthText,
	type SiteHealthReport,
	siteHealthResult,
	siteReportLimit,
} from "./health-check-site-reports";
import { isInventoryObjectName } from "./http-load-balancer-inventory";
import type { AnalyzeInventory } from "./inventory-analysis";
import { renderInventoryDependencies } from "./inventory-dependency-presentation";
import { readInventoryDependencyChain, readInventoryDependencyNamespaces } from "./inventory-resource-dependencies";
import {
	type InventoryDocumentText,
	inventoryResourceDocument,
	joinInventorySections as join,
	inventoryDocumentTable as table,
	type InventoryValueRows as ValueRows,
	inventoryValuesTable as valuesTable,
} from "./inventory-resource-document";
import {
	type OriginPoolAnalysisEvidence,
	type OriginPoolConditionEvidence,
	type OriginPoolEndpointEvidence,
	prepareOriginPoolAnalysis,
	renderOriginPoolAnalysis,
} from "./origin-pool-analysis";
import { ORIGIN_POOL_COLLECTION_PATH, ORIGIN_POOL_OBJECT_ROUTE, originPoolSettings } from "./origin-pool-inventory";
import type { XCSHApiClient } from "./xcsh-api-client";
import { isNamespaceName } from "./xcsh-namespace";

type Client = Pick<
	XCSHApiClient,
	| "readOriginPoolInventoryObject"
	| "readOriginPoolChildCollection"
	| "readGuidanceObject"
	| "readNamespaceInventory"
	| "readConsoleInventory"
	| "readHttpLoadBalancerInventory"
	| "readActiveInventoryServicePolicies"
	| "readInventoryServicePolicy"
>;
type Kind = "endpoints" | "clusters";
type Child = { kind: Kind; name: string; uid: string };
type Pool = { name: string; uid: string; namespace: string };
type Fields = Record<string, unknown>;

const childKinds = ["endpoints", "clusters"] as const;
const childLimit = 32;
const readConcurrency = 4;
const kindLabel = { endpoints: "Endpoint", clusters: "Cluster" } as const;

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
type Detail = { item: Fields; spec: Fields; status: unknown; label: string };
type ReportedStatus = {
	fields: ValueRows;
	diagnostics: string;
	conditions?: string[];
	evidence?: Pick<OriginPoolEndpointEvidence, "reportingSites" | "partial" | "probes">;
};

export async function readOriginPoolChildren(
	client: Client,
	name: string,
	namespace: string,
	subject: InventorySubject,
	checkCurrent: () => void,
	signal: AbortSignal,
	inventoryPort?: string,
	console?: ConsoleContext,
	analyze?: AnalyzeInventory,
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
	const title = namespace + "/" + name;
	const objectPath = ORIGIN_POOL_COLLECTION_PATH.replace("{namespace}", namespace) + "/" + name;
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
		return { markdown: join(["## " + readText(title), "The origin pool could not be verified in this namespace."]) };
	const pool: Pool = { name, namespace, uid };
	const [dependencyScope, lists] = await Promise.all([
		readInventoryDependencyNamespaces(client, scope, () => [], checkCurrent, signal),
		Promise.allSettled(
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
		),
	]);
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
						item: object.item,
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
		const names = objectList(detail.spec.health_checks).flatMap(ref => healthCheckReference(ref, scope) ?? []);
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
	const coverage = (kind: Kind) => {
		const list = lists[childKinds.indexOf(kind)]!;
		const children = list.status === "fulfilled" ? list.value.children : [];
		return {
			verified: children.flatMap(child => (details.has(child) ? (readText(child.name) ?? []) : [])),
			partial: list.status === "rejected" || list.value.partial || children.some(child => !details.has(child)),
		};
	};
	const children = { endpoints: coverage("endpoints"), clusters: coverage("clusters") };
	const [dependencies, sections] = await Promise.all([
		readInventoryDependencyChain(
			client,
			scope,
			{
				origin_pools: [{ namespace, name, item: selected.item }],
				clusters: [...details].flatMap(([child, detail]) =>
					child.kind === "clusters" ? [{ namespace, name: child.name, item: detail.item }] : [],
				),
			},
			dependencyScope.namespaces,
			checkCurrent,
			signal,
		),
		Promise.all(
			lists.map(async (list, index) => {
				const kind = childKinds[index]!;
				const title = `${kindLabel[kind]}s`;
				const heading = `### ${title}`;
				if (list.status === "rejected")
					return {
						markdown: join([heading, "XC could not read this collection."]),
						endpoints: [],
						conditions: [],
					};
				const { children, partial } = list.value;
				if (!children.length && !partial) return { markdown: "", endpoints: [], conditions: [] };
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
						const configuration =
							kind === "endpoints" ? endpointSettings(detail.spec, readText, inventoryPort) : [];
						const fields = [...configuration, ...(status?.fields ?? [])];
						const diagnostics = status?.diagnostics ?? "";
						const childName = readText(child.name);
						const condition: OriginPoolConditionEvidence | undefined =
							childName && status?.conditions?.length
								? { kind: kindLabel[kind], name: childName, reports: status.conditions }
								: undefined;
						const endpointName = kind === "endpoints" && childName;
						const endpoint: OriginPoolEndpointEvidence | undefined = endpointName
							? {
									name: endpointName,
									configuration: endpointSettings(detail.spec, readText),
									reportingSites: 0,
									partial: false,
									probes: [],
									...status?.evidence,
								}
							: undefined;
						return {
							name,
							endpoint,
							condition,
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
				return {
					markdown: join([
						reports.length || !namesTable ? heading : "",
						...reports,
						namesTable,
						partial
							? "Partial coverage. Some child objects could not be verified or exceeded the display limit."
							: "",
					]),
					endpoints: documents.flatMap(document => document.endpoint ?? []),
					conditions: documents.flatMap(document => document.condition ?? []),
				};
			}),
		),
	]);
	available();
	const usedBy = renderInventoryDependencies(
		namespace,
		dependencies.resources,
		dependencies.subsets,
		dependencyScope.incomplete || children.clusters.partial || dependencies.incomplete,
		{ text: readText, link: resourceLabel },
		dependencies.policyAttachments,
		true,
	);
	const heading = resourceLabel(title, objectPath, response.body, ORIGIN_POOL_OBJECT_ROUTE);
	const markdown = join(["## " + heading, usedBy.markdown, ...sections.map(section => section.markdown)]);
	return {
		markdown,
		consoleLinks,
		...(analyze && {
			analyze: async (signal: AbortSignal) => {
				checkCurrent();
				signal.throwIfAborted();
				const evidence: OriginPoolAnalysisEvidence = {
					pool: readText(title) ?? "",
					configuration: originPoolSettings(apiFields(selected.item.spec)),
					dependencies: usedBy.evidence,
					children,
					endpoints: sections.flatMap(section => section.endpoints),
					conditions: sections.flatMap(section => section.conditions),
				};
				const render = (output: string) => renderOriginPoolAnalysis(output, evidence, subject.secrets ?? []);
				const fallback = () => render("");
				const summary = await analyze(
					{
						resourceLabel: "Origin Pool",
						prepare: () => prepareOriginPoolAnalysis(markdown, evidence),
						render,
						fallback,
					},
					signal,
				).catch(() => undefined);
				signal.throwIfAborted();
				checkCurrent();
				return summary ?? fallback();
			},
		}),
	};
}

function address(value: unknown, text: InventoryDocumentText) {
	const addr = apiFields(value);
	return text(apiFields(addr?.ipv4 ?? addr?.ipv6)?.addr ?? addr?.addr ?? value);
}

function endpointAddress(spec: Fields, text: InventoryDocumentText) {
	return address(spec.ip ?? spec.hostname ?? spec.dns_name, text);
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
			if (rows.length >= siteReportLimit) {
				limited = true;
				break;
			}
			const rawHealth = Object.values(apiFields(version.health_status) ?? {})
				.map(value => reportedHealthText(value, text))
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
			const { checks, checksPartial } = readReportedSiteChecks(version, scope, text);
			for (const check of checks) {
				if (!stale && check.updatedAt > latestCheckUpdate) latestCheckUpdate = check.updatedAt;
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
				checksPartial,
				overviewCovered:
					!health ||
					(Boolean(version.site) &&
						JSON.stringify(rawHealth.map(siteHealthResult).sort()) ===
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

	const statusLimit = `Site status is limited to the first ${siteReportLimit} entries.`;
	if (!hasReportedValue && !configuredChecks.size)
		return limited ? { fields: [], diagnostics: statusLimit } : undefined;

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
	return {
		fields: shared,
		diagnostics,
		conditions: [...new Set(rows.flatMap(row => (row.fields[2] ? [row.fields[2]] : [])))],
		evidence: checkReport && {
			reportingSites: checkReport.reportingSites,
			partial: checkReport.partial,
			probes: [...checkReport.countsByCheck].flatMap(([check, siteCounts]) => {
				const label = text(check);
				if (!label) return [];
				return [
					{
						check: label,
						siteCounts,
						failureReasons: checkReport.failureReasonsByCheck.get(check) ?? [],
						settings: settings.get(check)?.fields,
					},
				];
			}),
		},
	};
}

type SiteStatus = SiteHealthReport & {
	overviewCovered: boolean;
	fields: Value[];
};
