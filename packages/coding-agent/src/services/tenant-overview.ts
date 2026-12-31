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
import {
	formatOverviewScalar,
	type OverviewScalar,
	type TenantOverviewFieldId,
	tenantOverviewFieldIds,
	tenantOverviewFields,
} from "./tenant-overview-fields";
import { ADMIN_LOGIN_OPTIONS_ROUTE, ADMIN_PUBLIC_IP_ROUTE, ADMIN_TENANT_OVERVIEW_ROUTE } from "./tenant-overview-paths";
import {
	fallbackVirtualSiteDescription,
	type VirtualSiteDescriptionFacts,
	virtualSiteDescriptionFacts,
} from "./virtual-site-description";
import { XCSHApiClient, XCSHApiError } from "./xcsh-api-client";
import { isManagedTenantId } from "./xcsh-delegated-access";
import { deriveTenantFromUrl, XCSH_API_TOKEN, XCSH_API_URL } from "./xcsh-env";
import { isNamespaceName } from "./xcsh-namespace";

type Fields = Record<string, unknown>;
type Section = Parameters<XCSHApiClient["readTenantOverview"]>[0];
export type OverviewStatus = "Loading" | "Access denied" | "Unavailable" | "No data returned";
type ReadResult<T> = { value: T } | { status: Exclude<OverviewStatus, "Loading"> };
export type TenantOverviewQuery = { mode: "overview" } | { mode: "fields"; fields: TenantOverviewFieldId[] };
export type OverviewPublicIps = {
	rows: ReadonlyArray<
		readonly [name: string, namespace: string, ipv4: string | null, ipv6: string | null, virtualSite: string | null]
	>;
	incomplete: boolean;
};
export type TenantOverviewReport = {
	mode: TenantOverviewQuery["mode"];
	tenant: string;
	fields: (ReadResult<OverviewScalar | OverviewPublicIps> & { id: TenantOverviewFieldId; link?: string })[];
};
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

type Scalars = Partial<Record<TenantOverviewFieldId, OverviewScalar>>;
type ScalarSection = Exclude<Section, "logo" | "publicIps">;
type SectionValues = Record<ScalarSection, Scalars> & {
	logo: { data: string; mime: string };
	publicIps: PublicIpInventory;
};

export type OverviewUpdate = {
	[K in Section]: { section: K; result: ReadResult<K extends ScalarSection ? OverviewField[] : SectionValues[K]> };
}[Section];

const unavailable = { status: "Unavailable" } as const;
const empty = { status: "No data returned" } as const;

export function formatConfiguredPublicIpCount(count: number, incomplete: boolean): string {
	return incomplete ? `Partial inventory · ${count} returned` : `${count} configured`;
}

function readStatus(
	status: number,
	missing: "No data returned" | "Unavailable" = "No data returned",
): Exclude<OverviewStatus, "Loading"> {
	return status === 401 || status === 403
		? "Access denied"
		: status === 204 || status === 404
			? missing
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

function overviewScalars(section: ScalarSection, object: Fields, secrets: readonly string[]): Scalars {
	const values: Scalars = {};
	for (const id of tenantOverviewFieldIds) {
		const { source, select } = tenantOverviewFields[id];
		if (source !== section || !select) continue;
		const value = select(object);
		if (value !== undefined)
			values[id] = typeof value === "string" ? displayApiText(cleanText(value, secrets)) : value;
	}
	if (section === "settings" && typeof object.display_name === "string") {
		values.displayName = displayApiText(cleanText(object.display_name, secrets)) || undefined;
	}
	return values;
}

function logo(object: Fields): SectionValues["logo"] | undefined {
	const { content_type: mime, data } = object;
	if (
		typeof mime !== "string" ||
		!/^image\/(?:png|jpeg|gif|webp)$/.test(mime) ||
		typeof data !== "string" ||
		data.length > 1_400_000 ||
		!/^[\w+/]+={0,2}$/.test(data)
	)
		return;
	return { mime, data };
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
	readonly scope: "Operating" | "Managed";
	readonly consoleUrl: string;
	readonly consoleLinks: { home?: string; overview?: string; login?: string; publicIps?: string };
	readonly #client: XCSHApiClient;
	readonly #secrets: string[];
	readonly #delegatedId?: string;
	#identity?: Promise<ReadResult<string>>;
	readonly #sections = new Map<Section, Promise<ReadResult<SectionValues[Section]>>>();

	constructor(
		snapshot: ContextExecutionSnapshot,
		private readonly signal: AbortSignal,
	) {
		const { environment, delegatedTenant } = snapshot;
		this.scope = delegatedTenant ? "Managed" : "Operating";
		const apiUrl = environment[XCSH_API_URL]!;
		const apiToken = environment[XCSH_API_TOKEN]!;
		const console = consoleContext(snapshot);
		this.#secrets = [...new Set([apiToken, ...snapshot.sensitiveKeys.map(key => environment[key])])].filter(Boolean);
		this.tenant = cleanText(
			delegatedTenant?.routeName ?? deriveTenantFromUrl(apiUrl) ?? new URL(apiUrl).hostname,
			this.#secrets,
		);
		this.consoleUrl = console?.base ?? new URL(apiUrl).href;
		const link = (query: string) => lookupConsole(console, { action: "link", query }).links[0]?.url;
		this.consoleLinks = {
			home: console?.base,
			overview: link(ADMIN_TENANT_OVERVIEW_ROUTE),
			login: link(ADMIN_LOGIN_OPTIONS_ROUTE),
			publicIps: link(ADMIN_PUBLIC_IP_ROUTE),
		};
		this.#client = new XCSHApiClient({ apiUrl, apiToken, delegatedTenant, timeoutMs: 5000 });
		this.#delegatedId = delegatedTenant?.tenantId;
	}

	#readIdentity(): Promise<ReadResult<string>> {
		this.#identity ??= this.#delegatedId
			? Promise.resolve({ value: this.#delegatedId })
			: this.#client.readNamespaceInventory(this.signal).then(
					({ tenantId }) => (isManagedTenantId(tenantId) ? { value: tenantId } : empty),
					error => (error instanceof XCSHApiError ? { status: readStatus(error.status ?? 0) } : unavailable),
				);
		return this.#identity;
	}

	async tenantId(): Promise<string | undefined> {
		const identity = await this.#readIdentity();
		if ("value" in identity) return identity.value;
	}

	#read<K extends Section>(section: K): Promise<ReadResult<SectionValues[K]>> {
		let read = this.#sections.get(section);
		if (!read) {
			read = this.#readSection(section).catch(() => unavailable);
			this.#sections.set(section, read);
		}
		return read as Promise<ReadResult<SectionValues[K]>>;
	}

	async #readSection(section: Section): Promise<ReadResult<SectionValues[Section]>> {
		this.signal.throwIfAborted();
		const summaryIdentity = section === "summary" ? await this.#readIdentity() : undefined;
		if (summaryIdentity && "status" in summaryIdentity) return summaryIdentity;
		const response = await this.#client.readTenantOverview(section, this.signal, summaryIdentity?.value);
		if (response.status !== 200) {
			return { status: readStatus(response.status, section === "publicIps" ? "Unavailable" : undefined) };
		}
		const object = apiFields(response.body);
		if (!object || response.invalidBody) return unavailable;
		if (section !== "publicIps" && !Object.keys(object).length) return empty;
		const tenantId =
			section === "settings" || section === "publicIps" || tenantIdentities(object).length
				? await this.tenantId()
				: undefined;
		if (!matchesTenant(object, tenantId) || (section === "settings" && (!tenantId || object.name !== tenantId)))
			return unavailable;
		if (section === "logo") {
			const value = logo(object);
			return value ? { value } : unavailable;
		}
		if (section === "publicIps") {
			const value = publicIpInventory(object, this.tenant, tenantId, this.#secrets, this.consoleLinks.publicIps);
			return value ? { value } : unavailable;
		}
		return { value: overviewScalars(section, object, this.#secrets) };
	}

	load(update: (update: OverviewUpdate) => void): void {
		for (const section of ["settings", "summary", "idm", "support", "flow", "logo", "publicIps"] as const) {
			void this.#read(section).then(result => {
				if (this.signal.aborted) return;
				if (section === "logo" || section === "publicIps" || "status" in result) {
					update({ section, result } as OverviewUpdate);
					return;
				}
				const values = result.value as Scalars;
				const fields = (Object.keys(values) as TenantOverviewFieldId[]).map(
					(id): OverviewField => [
						tenantOverviewFields[id].label,
						values[id] === undefined ? undefined : formatOverviewScalar(values[id]),
					],
				);
				update({ section, result: { value: fields } });
			});
		}
	}

	async query(query: TenantOverviewQuery): Promise<TenantOverviewReport> {
		const ids = query.mode === "overview" ? tenantOverviewFieldIds : [...new Set(query.fields)];
		const fields = await Promise.all(
			ids.map(async id => {
				const { source, group } = tenantOverviewFields[id];
				const link =
					source === "publicIps"
						? this.consoleLinks.publicIps
						: group === "Login Options" || (source === "idm" && id !== "displayName")
							? this.consoleLinks.login
							: this.consoleLinks.overview;
				const result = await this.#readField(id);
				return { id, ...result, ...(link && { link }) };
			}),
		);
		this.signal.throwIfAborted();
		return { mode: query.mode, tenant: this.tenant, fields };
	}

	async #readField(id: TenantOverviewFieldId): Promise<ReadResult<OverviewScalar | OverviewPublicIps>> {
		const { source } = tenantOverviewFields[id];
		if (source === "identity") {
			if (id === "tenantName") return { value: this.tenant };
			const result = await this.#readIdentity();
			return "status" in result ? result : { value: cleanText(result.value, this.#secrets) };
		}
		if (source === "logo") {
			const result = await this.#read(source);
			return "status" in result ? result : { value: "Custom logo configured" };
		}
		if (source === "publicIps") {
			const result = await this.#read(source);
			if ("status" in result) return result;
			const { card } = result.value;
			const cell = (value: unknown) => (typeof value === "string" ? cleanText(value, this.#secrets) : null);
			return {
				value: {
					rows: card.rows.map(([name, namespace, ipv4, ipv6, site]) => [
						cell(name) ?? "",
						cell(namespace) ?? "",
						cell(ipv4),
						cell(ipv6),
						cell(site),
					]),
					incomplete: card.incomplete,
				},
			};
		}
		const result = await this.#read(source);
		const value = "value" in result ? result.value[id] : undefined;
		if (value !== undefined) return { value };
		if (id === "displayName") {
			const settings = await this.#read("settings");
			if ("value" in settings && settings.value.displayName !== undefined)
				return { value: settings.value.displayName };
		}
		return "status" in result ? result : empty;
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
			const tenantId = await this.tenantId();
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
