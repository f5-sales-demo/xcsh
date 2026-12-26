import { isIP } from "node:net";
import { consoleContext, lookupConsole } from "../internal-urls/console-links";
import {
	apiFields,
	displayApiText,
	hasContinuation,
	safeApiText,
	sensitiveField,
} from "../tools/xcsh-api-presentation";
import type { ContextExecutionSnapshot } from "./context-execution";
import { type InventoryCard, isInventoryObjectName } from "./http-load-balancer-inventory";
import { ADMIN_PUBLIC_IP_ROUTE, ADMIN_TENANT_OVERVIEW_ROUTE, LOGIN_OPTIONS_ROUTE } from "./tenant-overview-paths";
import {
	fallbackVirtualSiteDescription,
	type VirtualSiteDescriptionFacts,
	virtualSiteDescriptionFacts,
} from "./virtual-site-description";
import { XCSHApiClient } from "./xcsh-api-client";
import { isManagedTenantId } from "./xcsh-delegated-access";
import { deriveTenantFromUrl, XCSH_API_TOKEN, XCSH_API_URL } from "./xcsh-env";
import { isNamespaceName } from "./xcsh-namespace";

type Fields = Record<string, unknown>;
type Section = Parameters<XCSHApiClient["readTenantOverview"]>[0];
export type OverviewStatus = "Loading" | "Access denied" | "Unavailable" | "No data returned";
type ReadResult<T> = { value: T } | { status: OverviewStatus };
type SiteReferenceLookup = ReadResult<{ entries: unknown[]; incomplete: boolean }>;
export type OverviewField = readonly [label: string, value: string | undefined];

export interface VirtualSiteReference {
	namespace: string;
	name: string;
	uid?: string;
}

export interface PublicIpInventory {
	card: InventoryCard;
	sites: (VirtualSiteReference | undefined)[];
}

type SectionValues = {
	settings: OverviewField[];
	idm: OverviewField[];
	support: OverviewField[];
	flow: OverviewField[];
	summary: OverviewField[];
	logo: { data: string; mime: string };
	publicIps: PublicIpInventory;
};

export type OverviewUpdate = {
	[K in Section]: { section: K; result: ReadResult<SectionValues[K]> };
}[Section];

const unavailable = { status: "Unavailable" } as const;
const empty = { status: "No data returned" } as const;

function readStatus(status: number): OverviewStatus {
	return status === 401 || status === 403
		? "Access denied"
		: status === 204 || status === 404
			? "No data returned"
			: "Unavailable";
}

function tenantIdentities(record: Fields): unknown[] {
	return [
		record.tenant,
		record.tenant_id,
		apiFields(record.system_metadata)?.tenant,
		apiFields(record.metadata)?.tenant,
	].filter(value => value != null && value !== "");
}

function matchesTenant(record: Fields, tenantId: string | undefined): boolean {
	return tenantIdentities(record).every(value => value === tenantId);
}

function cleanText(text: string, secrets: readonly string[]): string {
	for (const secret of secrets) text = text.replaceAll(secret, "[Redacted]");
	return safeApiText(text);
}

function safeJson(value: unknown, secrets: readonly string[], depth = 0): unknown {
	if (depth > 40) return "[Maximum depth]";
	if (typeof value === "string") return cleanText(value, secrets);
	if (Array.isArray(value)) return value.map(item => safeJson(item, secrets, depth + 1));
	const fields = apiFields(value);
	if (!fields) return value;
	return Object.fromEntries(
		Object.entries(fields).map(([key, item]) => [
			cleanText(key, secrets),
			sensitiveField(key) ? "[Redacted]" : safeJson(item, secrets, depth + 1),
		]),
	);
}

function fieldText(value: unknown, secrets: readonly string[]): string | undefined {
	if (typeof value === "string") return displayApiText(cleanText(value, secrets)) || undefined;
	if (typeof value === "number") return String(value);
	if (typeof value === "boolean") return value ? "Enabled" : "Disabled";
}

function namedFields(
	object: Fields | undefined,
	labels: Record<string, string>,
	secrets: readonly string[],
): OverviewField[] {
	return Object.entries(labels).map(([key, label]) => [label, fieldText(object?.[key], secrets)]);
}

function retentionPeriod(policy: unknown): string | undefined {
	if (policy === null) return "Never";
	const fields = apiFields(policy);
	if (!fields) return;
	if (apiFields(fields.retain_indefinitely) && fields.retention_days == null) return "Never";
	const days = fields.retention_days;
	if (fields.retain_indefinitely == null && typeof days === "number" && Number.isInteger(days) && days >= 0)
		return days === 1 ? "1 day" : days + " days";
}

function settingsFields(object: Fields, secrets: readonly string[]): OverviewField[] {
	const credentials = apiFields(object.max_credentials_expiry);
	return [
		...namedFields(
			object,
			{
				display_name: "Display name",
				company_name: "Company",
				sso_enabled: "SSO",
				scim_enabled: "SCIM",
				otp_enabled: "OTP",
			},
			secrets,
		),
		...namedFields(
			credentials,
			{
				max_api_certificate_expiry_days: "Max API certificate expiry (days)",
				max_api_token_expiry_days: "Max API token expiry (days)",
				max_kube_config_expiry_days: "Max kubeconfig expiry (days)",
			},
			secrets,
		),
		["Expired credentials auto-deletion period", retentionPeriod(credentials?.retention_policy)],
	];
}

function duration(value: unknown): string | undefined {
	const object = apiFields(value);
	if (!object) return;
	for (const unit of ["seconds", "minutes", "hours", "days"]) {
		const amount = apiFields(object[unit])?.duration;
		if (typeof amount === "number" || (typeof amount === "string" && /^\d+$/.test(amount)))
			return `${amount} ${unit}`;
	}
}

function idmFields(object: Fields, secrets: readonly string[]): OverviewField[] {
	const expiry = apiFields(object.user_session_expiration);
	const password = apiFields(object.password_policy);
	return [
		[
			"Display name",
			fieldText(apiFields(object.tenant_details)?.display_name, secrets) ??
				fieldText(apiFields(object.basic_configuration)?.display_name, secrets),
		],
		["Absolute session timeout", duration(expiry?.absolute_timeout)],
		["Idle session timeout", duration(expiry?.idle_timeout)],
		[
			"Brute-force detection · max login failures",
			fieldText(apiFields(object.brute_force_detection_settings)?.max_login_failures, secrets) ??
				fieldText(apiFields(object.brute_force_detection)?.max_login_failures, secrets),
		],
		...namedFields(
			password,
			{
				minimum_length: "Password minimum length",
				expire_password: "Password expiry (days)",
				digits: "Minimum digits",
				lowercase_characters: "Minimum lowercase",
				uppercase_characters: "Minimum uppercase",
				special_characters: "Minimum special characters",
				not_recently_used: "Password history size",
				not_username: "Disallow username as password",
			},
			secrets,
		),
	];
}

function supportFields(object: Fields): OverviewField[] {
	const access = apiFields(object.access_config);
	const status =
		access?.disable === true
			? "Disabled"
			: apiFields(access?.read_write_all)
				? "Read/write"
				: apiFields(access?.read_write_ns)
					? "Read/write in selected namespaces"
					: apiFields(access?.read_only)
						? "Read only"
						: undefined;
	return [["Support access", status]];
}

function flowFields(object: Fields, secrets: readonly string[]): OverviewField[] {
	const status = (value: unknown) => {
		if (value === "AS_NONE") return "Disabled";
		const label = fieldText(value, secrets)?.replace(/^AS_/, "").toLowerCase().replaceAll("_", " ");
		return label ? label[0]!.toUpperCase() + label.slice(1) : undefined;
	};
	return [
		["Flow collection", status(object.result)],
		["Flow anomaly detection", status(object.flow_anomaly_detection_result)],
	];
}

const ip = (value: unknown, version: number): string | null =>
	typeof value === "string" && isIP(value) === version ? value : null;

function publicIpInventory(
	object: Fields,
	tenant: string,
	tenantId: string | undefined,
	secrets: readonly string[],
	link?: string,
): PublicIpInventory | undefined {
	if (!Array.isArray(object.items)) return;
	const rows: InventoryCard["rows"] = [];
	const rowNamespaces: string[] = [];
	const rowConfigurations: NonNullable<InventoryCard["rowConfigurations"]> = [];
	const sites: PublicIpInventory["sites"] = [];
	const seen = new Set<string>();
	for (const item of object.items) {
		const record = apiFields(item);
		const metadata = apiFields(record?.metadata);
		const spec = apiFields(record?.get_spec) ?? apiFields(record?.spec);
		const name = record?.name ?? metadata?.name;
		const namespace = record?.namespace ?? metadata?.namespace;
		if (!record || !matchesTenant(record, tenantId) || !isInventoryObjectName(name) || !isNamespaceName(namespace))
			continue;
		const identity = `${namespace}/${name}`;
		if (seen.has(identity)) continue;
		seen.add(identity);
		// Public IP configuration admits one virtual-site association.
		const ref =
			Array.isArray(spec?.virtual_sites) && spec.virtual_sites.length === 1
				? apiFields(spec.virtual_sites[0])
				: undefined;
		const refName = ref?.name;
		const refNamespace = ref?.namespace;
		const validRef = isInventoryObjectName(refName) && isNamespaceName(refNamespace);
		rows.push([name, namespace, ip(spec?.ip, 4), ip(spec?.ipv6, 6), validRef ? `${refNamespace}/${refName}` : null]);
		rowNamespaces.push(namespace);
		rowConfigurations.push(safeJson(record, secrets) as Fields);
		sites.push(
			validRef &&
				ref &&
				matchesTenant(ref, tenantId) &&
				(ref.kind == null || /^(?:ves\.io\.schema\.)?virtual_site(?:\.Object)?$/.test(String(ref.kind)))
				? {
						name: refName,
						namespace: refNamespace,
						uid: typeof ref.uid === "string" && ref.uid ? ref.uid : undefined,
					}
				: undefined,
		);
	}
	return {
		sites,
		card: {
			version: 1,
			id: crypto.randomUUID(),
			title: "Public IP Addresses",
			link,
			breadcrumbs: [],
			scope: tenant,
			tenant,
			query: {
				namespace: "",
				routeId: ADMIN_PUBLIC_IP_ROUTE,
				columns: ["name", "namespace", "ipv4", "ipv6", "virtualSite"],
				filters: {},
			},
			rows,
			rowNamespaces,
			rowConfigurations,
			matched: rows.length,
			examined: object.items.length,
			unclassified: 0,
			incomplete:
				rows.length < object.items.length ||
				hasContinuation(object) ||
				(Array.isArray(object.errors) && object.errors.length > 0),
		},
	};
}

function configurationRows(value: unknown, path: string, rows: string[][]): void {
	if (Array.isArray(value)) {
		for (const [index, item] of value.entries()) configurationRows(item, path + " [" + (index + 1) + "]", rows);
	} else {
		const fields = apiFields(value);
		if (fields) {
			for (const [key, item] of Object.entries(fields)) {
				const label = key.replaceAll("_", " ");
				configurationRows(item, path ? path + " / " + label : label, rows);
			}
		} else if (value != null && String(value).trim()) {
			rows.push([path, String(value)]);
		}
	}
}

type MarkdownCell = string | { text: string; href: string };
type ReferenceLink = (kind: string, namespace: string, name: string) => string | undefined;

function markdownTable(rows: MarkdownCell[][]): string {
	const columns = rows[0] ?? [];
	const escapeCell = (cell: string) => cell.replace(/\s+/g, " ").replace(/[\\|*\x60_[\]<>~:]/g, "\\$&");
	const cellText = (cell: MarkdownCell) =>
		typeof cell === "string" ? escapeCell(cell) : "[" + escapeCell(cell.text) + "](<" + cell.href + ">)";
	const line = (cells: MarkdownCell[]) => "| " + cells.map(cellText).join(" | ") + " |";
	return [line(columns.map(() => "")), line(columns.map(() => "---")), ...rows.map(line)].join("\n");
}

const referenceTypeLabels = new Map([
	["public_ip", "Public IP"],
	["http_loadbalancer", "HTTP load balancer"],
	["tcp_loadbalancer", "TCP load balancer"],
	["udp_loadbalancer", "UDP load balancer"],
	["origin_pool", "Origin pool"],
	["advertise_policy", "Advertise policy"],
]);

// XC generates these child configurations for the user-facing load balancer or origin pool.
const generatedReferenceNames = new Map([
	["advertise_policy", /^ves-io-(?:http|tcp|udp)-loadbalancer-[-a-z0-9]+-[a-f0-9]{10,}$/],
	["endpoint", /^ves-io-origin-pool-[-a-z0-9]+-[a-f0-9]{10,}$/],
]);

function referenceRows(
	referring: readonly unknown[],
	site: VirtualSiteReference,
	tenantId: string | undefined,
	inventory: PublicIpInventory | undefined,
	secrets: readonly string[],
	linkReference?: ReferenceLink,
) {
	const references = new Map<string, MarkdownCell[]>();
	let invalidEntry = false;
	const add = (kind: string, namespace: string, name: string) => {
		const type = referenceTypeLabels.get(kind) ?? kind.replaceAll("_", " ");
		const identity = namespace + "/" + name;
		const text = cleanText(identity, secrets);
		const href = text === identity ? linkReference?.(kind, namespace, name) : undefined;
		references.set(kind + "/" + identity, [type, href ? { text, href } : text]);
	};
	for (const candidate of referring) {
		const ref = apiFields(candidate);
		const { kind, namespace, name } = ref ?? {};
		if (ref && !matchesTenant(ref, tenantId)) continue;
		if (
			!ref ||
			!isNamespaceName(namespace) ||
			typeof name !== "string" ||
			!/^[a-z](?:[-a-z0-9]*[a-z0-9])?$/.test(name)
		) {
			invalidEntry = true;
			continue;
		}
		const type =
			typeof kind === "string"
				? /^(?:ves\.io\.schema\.(?:views\.)?)?([a-z0-9_]+)(?:\.Object)?$/.exec(kind)?.[1]
				: undefined;
		if (type && generatedReferenceNames.get(type)?.test(name)) continue;
		add(type ?? "Configuration", namespace, name);
	}
	for (const [index, ref] of inventory?.sites.entries() ?? []) {
		if (ref?.namespace !== site.namespace || ref.name !== site.name || (ref.uid && site.uid && ref.uid !== site.uid))
			continue;
		const [name, namespace] = inventory?.card.rows[index] ?? [];
		if (isInventoryObjectName(name) && isNamespaceName(namespace)) add("public_ip", namespace, name);
	}
	return { rows: [...references.values()], invalidEntry };
}

export class TenantOverview {
	readonly tenant: string;
	readonly consoleUrl: string;
	readonly consoleLinks: { home?: string; overview?: string; loginOptions?: string; publicIps?: string };
	readonly #client: XCSHApiClient;
	readonly #secrets: string[];
	readonly #identity: Promise<string | undefined>;

	constructor(
		snapshot: ContextExecutionSnapshot,
		private readonly signal: AbortSignal,
	) {
		const { environment, delegatedTenant } = snapshot;
		const apiUrl = environment[XCSH_API_URL]!;
		const apiToken = environment[XCSH_API_TOKEN]!;
		const console = consoleContext(snapshot);
		this.tenant = delegatedTenant?.routeName ?? deriveTenantFromUrl(apiUrl) ?? new URL(apiUrl).hostname;
		this.consoleUrl = console?.base ?? new URL(apiUrl).href;
		const link = (query: string) => lookupConsole(console, { action: "link", query }).links[0]?.url;
		this.consoleLinks = {
			home: console?.base,
			overview: link(ADMIN_TENANT_OVERVIEW_ROUTE),
			loginOptions: link(LOGIN_OPTIONS_ROUTE),
			publicIps: link(ADMIN_PUBLIC_IP_ROUTE),
		};
		this.#client = new XCSHApiClient({ apiUrl, apiToken, delegatedTenant, timeoutMs: 5000 });
		this.#secrets = [...new Set([apiToken, ...snapshot.sensitiveKeys.map(key => environment[key])])].filter(Boolean);
		this.#identity = delegatedTenant
			? Promise.resolve(delegatedTenant.tenantId)
			: this.#client.readNamespaceInventory(signal).then(
					({ tenantId }) => (isManagedTenantId(tenantId) ? tenantId : undefined),
					() => undefined,
				);
	}

	tenantId(): Promise<string | undefined> {
		return this.#identity;
	}

	load(update: (update: OverviewUpdate) => void): void {
		const run = <K extends Section>(
			section: K,
			project: (object: Fields, tenantId: string | undefined) => SectionValues[K] | undefined,
		) => {
			void (async () => {
				const response =
					section === "summary"
						? await this.#client.readTenantOverview(section, this.signal, await this.#identity)
						: await this.#client.readTenantOverview(section, this.signal);
				if (response.status !== 200) return { status: readStatus(response.status) };
				const object = apiFields(response.body);
				if (!object || response.invalidBody) return unavailable;
				if (!Object.keys(object).length) return empty;
				const tenantId =
					section === "settings" || section === "publicIps" || tenantIdentities(object).length
						? await this.#identity
						: undefined;
				if (!matchesTenant(object, tenantId)) return unavailable;
				const value = project(object, tenantId);
				return value === undefined ? empty : { value };
			})()
				.catch(() => unavailable)
				.then(result => {
					if (!this.signal.aborted) update({ section, result } as OverviewUpdate);
				});
		};
		run("settings", (object, tenantId) => {
			if (object.name !== tenantId) throw new Error("Tenant settings identity mismatch.");
			return settingsFields(object, this.#secrets);
		});
		run("summary", object => [
			["Default public IPv4 VIP", ip(object.vip, 4) ?? undefined],
			["Default public IPv6 VIP", ip(object.vip_v6, 6) ?? undefined],
			["Persistent log storage region", fieldText(object.preferred_lma_region, this.#secrets)],
		]);
		run("idm", object => idmFields(object, this.#secrets));
		run("support", supportFields);
		run("flow", object => flowFields(object, this.#secrets));
		run("logo", ({ content_type: mime, data }) => {
			if (
				typeof mime !== "string" ||
				!/^image\/(?:png|jpeg|gif|webp)$/.test(mime) ||
				typeof data !== "string" ||
				data.length > 1_400_000 ||
				!/^[\w+/]+={0,2}$/.test(data)
			)
				return;
			return { mime, data };
		});
		run("publicIps", (object, tenantId) =>
			publicIpInventory(object, this.tenant, tenantId, this.#secrets, this.consoleLinks.publicIps),
		);
	}

	async #readSiteReferences(
		site: VirtualSiteReference,
		tenantId: string | undefined,
		signal: AbortSignal,
	): Promise<SiteReferenceLookup> {
		try {
			const response = await this.#client.readTenantVirtualSite(site.namespace, site.name, signal, "references");
			if (response.status !== 200) return { status: readStatus(response.status) };
			const body = apiFields(response.body);
			const metadata = apiFields(body?.metadata);
			const uid = apiFields(body?.system_metadata)?.uid;
			// Referring-objects responses normally omit identity metadata. Any returned identity must agree.
			if (
				!body ||
				!matchesTenant(body, tenantId) ||
				(body.metadata != null && (metadata?.namespace !== site.namespace || metadata?.name !== site.name)) ||
				(site.uid && uid != null && uid !== site.uid) ||
				!Array.isArray(body.referring_objects)
			)
				return unavailable;
			return {
				value: {
					entries: body.referring_objects,
					incomplete: hasContinuation(body) || (Array.isArray(body.errors) && body.errors.length > 0),
				},
			};
		} catch {
			return unavailable;
		}
	}

	async readSite(
		site: VirtualSiteReference,
		inventory: PublicIpInventory | undefined,
		signal: AbortSignal,
		description: {
			publish(text: string): void;
			generate(facts: VirtualSiteDescriptionFacts, signal: AbortSignal): Promise<string | undefined>;
			linkReference?: ReferenceLink;
		},
	): Promise<string> {
		const bound = AbortSignal.any([this.signal, signal]);
		try {
			bound.throwIfAborted();
			const response = await this.#client.readTenantVirtualSite(site.namespace, site.name, bound);
			if (response.status !== 200) return readStatus(response.status);
			const object = apiFields(response.body);
			const metadata = apiFields(object?.metadata);
			const tenantId = await this.#identity;
			if (
				!object ||
				!matchesTenant(object, tenantId) ||
				metadata?.namespace !== site.namespace ||
				metadata?.name !== site.name ||
				(site.uid && apiFields(object.system_metadata)?.uid !== site.uid)
			)
				return "Unavailable · the virtual site response did not match the requested configuration.";
			const spec = apiFields(object.spec);
			const fields: string[][] = [];
			const metadataFields: string[][] = [];
			configurationRows(safeJson(spec, this.#secrets), "", fields);
			configurationRows(safeJson(metadata, this.#secrets), "", metadataFields);
			const detailRefs = Array.isArray(object.referring_objects) ? object.referring_objects : [];
			const facts = virtualSiteDescriptionFacts(spec);
			let sentence = facts && fallbackVirtualSiteDescription(facts);
			let lookup: SiteReferenceLookup | undefined;
			const render = () => {
				const found = lookup && "value" in lookup ? lookup.value : undefined;
				const refs = referenceRows(
					[...detailRefs, ...(found?.entries ?? [])],
					site,
					tenantId,
					inventory,
					this.#secrets,
					description.linkReference,
				);
				const sections = sentence ? ["## Description", sentence] : [];
				sections.push(
					"## Configuration",
					fields.length ? markdownTable(fields) : "No configuration returned.",
					"## Referenced by",
				);
				if (refs.rows.length) sections.push(markdownTable(refs.rows));
				if (!lookup) sections.push("Looking up direct references in XC…");
				else if ("status" in lookup) {
					sections.push(
						"XC direct reference lookup · " + lookup.status,
						inventory
							? "Showing available references from the site details and visible Public IP inventory."
							: "Showing available references from the site details.",
					);
				} else {
					if (!refs.rows.length) sections.push("No user-facing direct references found.");
					if (found?.incomplete) sections.push("XC returned an incomplete reference list.");
					if (refs.invalidEntry)
						sections.push("XC returned reference entries with missing or invalid names or namespaces.");
					if (inventory?.card.incomplete) sections.push("The Public IP inventory is incomplete.");
					sections.push(
						inventory
							? "Direct references from XC and the visible Public IP inventory."
							: "Direct references from XC.",
					);
				}
				if (metadataFields.length) sections.push("## Metadata", markdownTable(metadataFields));
				return sections.join("\n\n");
			};
			const publish = () => {
				if (!bound.aborted) description.publish(render());
			};
			publish();
			await Promise.all([
				this.#readSiteReferences(site, tenantId, bound).then(result => {
					lookup = result;
					publish();
				}),
				facts &&
					description
						.generate(facts, bound)
						.catch(() => undefined)
						.then(generated => {
							if (generated) {
								sentence = generated;
								publish();
							}
						}),
			]);
			return render();
		} catch {
			return "Unavailable";
		}
	}
}
