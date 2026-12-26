import { stripVTControlCharacters } from "node:util";
import type { CreateQuotaDecision, CreateQuotaGuard, HttpTransport } from "@f5-sales-demo/pi-resource-management";
import { kindResolver, specification } from "./specification.js";

export const QUOTA_USAGE_PATH = "/api/web/namespaces/system/quota/usage";
export const QUOTA_LIMITS_PATH = "/api/web/namespaces/system/quota/limits";
const legacy = { objects: "quota_usage", resources: "float_quota_usage", apis: "api_limits" } as const;
export type QuotaCategory = keyof typeof legacy;
export const QUOTA_CATEGORIES: readonly QuotaCategory[] = ["objects", "resources", "apis"];

type ObjectValue = Record<string, unknown>;
type QuotaRows = Record<QuotaCategory, Map<string, QuotaRow>>;
type Field<T> = T | null | undefined; // null means invalid or conflicting; undefined means absent.

type QuotaApiLimit = Pick<QuotaRow, "rate" | "burst" | "unit">;

export interface QuotaComparison {
	outcome: "agrees" | "conflict" | "unverified";
	usageMaximum?: Field<number>;
	configuredMaximum?: Field<number>;
	usageApi?: QuotaApiLimit;
	configuredApi?: QuotaApiLimit;
}

export interface QuotaRow {
	category: QuotaCategory;
	key: string;
	description?: string;
	displayName?: string;
	displayNameSource?: "usage" | "limits";
	used?: Field<number>;
	maximum?: Field<number>;
	rate?: Field<number>;
	burst?: Field<number>;
	unit?: Field<string>;
	comparison?: QuotaComparison;
}

export interface QuotaEndpoint {
	status?: number;
	failure?: "connection unavailable" | "request failed" | "cancelled";
}

export interface QuotaEvidence {
	rows: QuotaRows;
	usage: QuotaEndpoint;
	limits?: QuotaEndpoint;
	observedAt: string;
	missingCategories: QuotaCategory[];
}

function quotaObject(value: unknown): ObjectValue | undefined {
	return value && typeof value === "object" && !Array.isArray(value) ? (value as ObjectValue) : undefined;
}

function field(value: unknown, valid: (value: number) => boolean): Field<number> {
	if (value === undefined) return undefined;
	return typeof value === "number" && Number.isFinite(value) && valid(value) ? value : null;
}

function reconcile<T>(first: Field<T>, second: Field<T>): Field<T> {
	if (first === undefined) return second;
	if (second === undefined || first === second) return first;
	return null;
}

export function quotaMetadataText(value: unknown): string | undefined {
	if (typeof value !== "string") return undefined;
	return (
		stripVTControlCharacters(value)
			.replace(/\s+/gu, " ")
			.replace(/[\p{Cc}\p{Bidi_Control}]/gu, "")
			.trim() || undefined
	);
}

function quotaMetadata(
	reported?: QuotaRow,
	configured?: QuotaRow,
): Pick<QuotaRow, "description" | "displayName" | "displayNameSource"> {
	const name = reported?.displayName !== undefined ? reported : configured;
	return {
		description: reported?.description ?? configured?.description,
		displayName: name?.displayName,
		displayNameSource: name?.displayNameSource,
	};
}

function normalizeRow(
	category: QuotaCategory,
	key: string,
	value: unknown,
	isLegacy: boolean,
	source: NonNullable<QuotaRow["displayNameSource"]>,
): QuotaRow {
	const entry = quotaObject(value);
	const displayName = quotaMetadataText(entry?.display_name);
	const metadata = {
		description: quotaMetadataText(entry?.description),
		displayName,
		displayNameSource: displayName === undefined ? undefined : source,
	};
	const nestedField = (parent: unknown, child: string) =>
		parent === undefined ? undefined : (quotaObject(parent) ?? { [child]: null })[child];
	if (category === "apis") {
		const limit = quotaObject(entry?.api_limit ?? (isLegacy ? entry : undefined));
		const unit = limit?.unit;
		return {
			category,
			key,
			...metadata,
			used: source === "usage" ? field(nestedField(entry?.usage, "current"), number => number >= 0) : undefined,
			rate: field(limit?.rate, number => number >= 0),
			burst: field(limit?.burst, number => number >= 0),
			unit: unit === undefined ? undefined : typeof unit === "string" && /^[a-z-]+$/.test(unit) ? unit : null,
		};
	}

	const integer = category === "objects";
	const valid = (number: number) => number >= 0 && (!integer || Number.isSafeInteger(number));
	const usage = field(nestedField(entry?.usage, "current"), valid);
	return {
		category,
		key,
		...metadata,
		used: reconcile(usage, isLegacy ? field(quotaObject(entry?.usage)?.number, valid) : undefined),
		maximum: field(entry ? nestedField(entry.limit, "maximum") : null, number => number === -1 || valid(number)),
	};
}

function readRows(
	body: ObjectValue | undefined,
	source: NonNullable<QuotaRow["displayNameSource"]>,
): { rows: QuotaRows; missing: QuotaCategory[] } {
	const rows: QuotaRows = { objects: new Map(), resources: new Map(), apis: new Map() };
	const missing: QuotaCategory[] = [];
	for (const category of QUOTA_CATEGORIES) {
		const useLegacy = !body || !Object.hasOwn(body, category);
		const entries = quotaObject(body?.[useLegacy ? legacy[category] : category]);
		if (!entries) missing.push(category);
		for (const [key, value] of Object.entries(entries ?? {})) {
			// Report only identifier-shaped keys so arbitrary response text cannot reach a terminal.
			if (/^[A-Za-z0-9_./:{}-]+$/.test(key))
				rows[category].set(key, normalizeRow(category, key, value, useLegacy, source));
		}
	}
	return { rows, missing };
}

function compareQuotaRows(reported: QuotaRow | undefined, configured: QuotaRow | undefined): QuotaRow {
	const row = { ...(reported ?? configured)!, ...quotaMetadata(reported, configured) };
	const fields = row.category === "apis" ? (["rate", "burst", "unit"] as const) : (["maximum"] as const);
	const pairs = fields.map(field => [reported?.[field], configured?.[field]]);
	const conflict = pairs.some(([left, right]) => left != null && right != null && left !== right);
	const agrees = pairs.every(([left, right]) => left != null && left === right);
	const comparison: QuotaComparison = {
		outcome: conflict ? "conflict" : agrees ? "agrees" : "unverified",
		usageMaximum: reported?.maximum,
		configuredMaximum: configured?.maximum,
	};
	if (row.category === "apis") {
		const api = (source: QuotaRow | undefined) =>
			source && { rate: source.rate, burst: source.burst, unit: source.unit };
		return {
			...row,
			rate: agrees ? row.rate : null,
			burst: agrees ? row.burst : null,
			unit: agrees ? row.unit : null,
			comparison: { ...comparison, usageApi: api(reported), configuredApi: api(configured) },
		};
	}
	return { ...row, used: reported?.used, maximum: agrees ? row.maximum : null, comparison };
}

async function readEndpoint(
	transport: HttpTransport | undefined,
	apiBase: string,
	path: string,
	signal?: AbortSignal,
): Promise<{ endpoint: QuotaEndpoint; body?: ObjectValue }> {
	if (!transport) return { endpoint: { failure: "connection unavailable" } };
	try {
		signal?.throwIfAborted();
		const { httpStatus, body } = await transport.request({
			method: "GET",
			url: apiBase.replace(/\/+$/, "") + path,
			signal,
		});
		signal?.throwIfAborted();
		return { endpoint: { status: httpStatus }, body: httpStatus === 200 ? body : undefined };
	} catch {
		return { endpoint: { failure: signal?.aborted ? "cancelled" : "request failed" } };
	}
}

export interface QuotaSelection {
	key?: string;
	keys?: readonly string[];
	category?: QuotaCategory;
	verifyLimits?: boolean;
}

function quotaSelection(rows: QuotaRows, options: QuotaSelection) {
	const categories = options.category ? [options.category] : QUOTA_CATEGORIES;
	const keys = options.keys ?? (options.key === undefined ? undefined : [options.key]);
	const fallbackKeys = new Set(
		keys?.filter(key =>
			categories.every(category => {
				const row = rows[category].get(key);
				return row === undefined || (category === "apis" ? row.rate === undefined : row.maximum === undefined);
			}),
		),
	);
	return { categories, keys, fallbackKeys };
}

function applyQuotaLimits(
	rows: QuotaRows,
	configured: QuotaRows,
	selection: ReturnType<typeof quotaSelection>,
	verifyLimits?: boolean,
): void {
	const { categories, keys, fallbackKeys } = selection;
	for (const category of categories) {
		if (verifyLimits) {
			const compared = keys ?? new Set([...rows[category].keys(), ...configured[category].keys()]);
			for (const key of compared) {
				const reported = rows[category].get(key);
				const limit = configured[category].get(key);
				if (reported || limit) rows[category].set(key, compareQuotaRows(reported, limit));
			}
			continue;
		}
		for (const key of keys ?? []) {
			const limit = configured[category].get(key);
			if (!limit) continue;
			const reported = rows[category].get(key);
			if (!fallbackKeys.has(key)) {
				if (reported) rows[category].set(key, { ...reported, ...quotaMetadata(reported, limit) });
				continue;
			}
			rows[category].set(key, {
				...limit,
				...quotaMetadata(reported, limit),
				used: reported?.used,
				maximum: reconcile(reported?.maximum, limit.maximum),
				rate: reconcile(reported?.rate, limit.rate),
				burst: reconcile(reported?.burst, limit.burst),
				unit: reconcile(reported?.unit, limit.unit),
			});
		}
	}
}

export async function readTenantQuotaSelections(
	apiBase: string,
	transport: HttpTransport | undefined,
	options: readonly QuotaSelection[],
	signal?: AbortSignal,
): Promise<QuotaEvidence[]> {
	const usage = await readEndpoint(transport, apiBase, QUOTA_USAGE_PATH, signal);
	const observedAt = new Date().toISOString();
	const { rows, missing } = readRows(usage.body, "usage");
	const selections = options.map(option => quotaSelection(rows, option));
	const needsLimits = options.map(
		(option, index) =>
			option.verifyLimits || (usage.endpoint.status === 200 && selections[index].fallbackKeys.size > 0),
	);
	const limits =
		!signal?.aborted && needsLimits.some(Boolean)
			? await readEndpoint(transport, apiBase, QUOTA_LIMITS_PATH, signal)
			: undefined;
	const configured = limits && readRows(limits.body, "limits").rows;
	return options.map((option, index) => {
		const projected = {
			objects: new Map(rows.objects),
			resources: new Map(rows.resources),
			apis: new Map(rows.apis),
		};
		if (configured && needsLimits[index])
			applyQuotaLimits(projected, configured, selections[index], option.verifyLimits);
		return {
			rows: projected,
			usage: usage.endpoint,
			observedAt,
			missingCategories: missing,
			limits: needsLimits[index] ? limits?.endpoint : undefined,
		};
	});
}

export async function readTenantQuotas(
	apiBase: string,
	transport: HttpTransport | undefined,
	options: QuotaSelection & { signal?: AbortSignal } = {},
): Promise<QuotaEvidence> {
	const [evidence] = await readTenantQuotaSelections(apiBase, transport, [options], options.signal);
	return evidence;
}

export function quotaHeadroom(row: QuotaRow | undefined, consumed = 0): number | undefined {
	if (row?.category !== "objects" || row.used == null || row.maximum == null || row.maximum < 0) return undefined;
	return Math.max(0, row.maximum - row.used - consumed);
}

// These object counter keys were observed on the quota endpoint. Only catalog
// collection paths with a documented POST are eligible for a create preflight.
const verifiedKinds = [
	"app_firewall",
	"app_type",
	"certificate",
	"healthcheck",
	"http_loadbalancer",
	"ip_prefix_set",
	"network_policy",
	"origin_pool",
	"rate_limiter",
	"service_policy",
	"service_policy_rule",
	"tcp_loadbalancer",
	"user",
	"virtual_host",
];
let createRoutes: Map<string, string> | undefined;

export function quotaKindForCreatePath(path: string): string | undefined {
	if (!createRoutes) {
		const normalize = (path: string) => path.replaceAll("{metadata.namespace}", "{namespace}");
		const posts = new Set(
			Object.values(specification.catalog).flatMap(category =>
				category.operations
					.filter(operation => operation.method.toLowerCase() === "post")
					.map(operation => normalize(operation.path)),
			),
		);
		// The upstream namespace API is catalogued in the generated backup
		// endpoints and is absent from the resource manifest resolver.
		createRoutes = new Map([["/api/web/namespaces", "namespace"]]);
		for (const kind of verifiedKinds) {
			try {
				const route = kindResolver.resolveKind(kind).paths.create;
				if (posts.has(route)) createRoutes.set(route, kind);
			} catch {
				// The installed catalog can omit capabilities.
			}
		}
	}
	const pathname = path.split("?", 1)[0].replace(/\/$/, "");
	return createRoutes.get(pathname.replace(/^(\/api\/(?:config|web)\/namespaces\/)[^/]+(?=\/)/, "$1{namespace}"));
}

export function quotaReadSignal(signal?: AbortSignal): AbortSignal {
	const timeout = AbortSignal.timeout(3_000);
	return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

export class CreateQuotaPreflight implements CreateQuotaGuard {
	#snapshot?: Promise<QuotaEvidence>;
	#limits?: Promise<QuotaRows>;
	readonly #consumed = new Map<string, number>();
	readonly #uncertain = new Set<string>();

	constructor(
		private readonly apiBase: string,
		private readonly transport: HttpTransport,
		private readonly signal?: AbortSignal,
	) {}

	async check(path: string): Promise<CreateQuotaDecision> {
		const kind = quotaKindForCreatePath(path);
		if (!kind) return { outcome: "unknown" };
		if (this.#uncertain.has(kind)) this.reset();
		this.#snapshot ??= readTenantQuotas(this.apiBase, this.transport, { signal: quotaReadSignal(this.signal) });
		const snapshot = await this.#snapshot;
		this.signal?.throwIfAborted();
		const row = snapshot.rows.objects.get(kind);
		if (row?.used == null) return { outcome: "unknown", kind };
		let maximum = row.maximum;
		if (maximum === undefined) {
			this.#limits ??= readEndpoint(
				this.transport,
				this.apiBase,
				QUOTA_LIMITS_PATH,
				quotaReadSignal(this.signal),
			).then(result => readRows(result.body, "limits").rows);
			maximum = (await this.#limits).objects.get(kind)?.maximum;
			this.signal?.throwIfAborted();
		}
		if (maximum == null || maximum < 0) return { outcome: "unknown", kind };
		const acceptedCreates = this.#consumed.get(kind) ?? 0;
		const remaining = maximum - row.used - acceptedCreates;
		const projectedRemaining = Math.max(0, remaining - 1);
		const counts = `observed usage ${row.used} · limit ${maximum}${acceptedCreates ? ` · accepted in this batch ${acceptedCreates}` : ""}`;
		const message =
			remaining <= 0
				? `Tenant quota exhausted for ${kind} · ${counts} · remaining 0. No create request was sent.`
				: projectedRemaining <= 1
					? `Tenant quota for ${kind} · ${counts} · projected remaining ${projectedRemaining}.`
					: undefined;
		return {
			outcome: remaining <= 0 ? "blocked" : "allowed",
			kind,
			observedUsage: row.used,
			acceptedCreates,
			limit: maximum,
			projectedRemaining,
			message,
		};
	}

	recordCreate(kind: string): void {
		this.#consumed.set(kind, (this.#consumed.get(kind) ?? 0) + 1);
	}

	recordUncertain(kind: string): void {
		this.#uncertain.add(kind);
	}

	reset(): void {
		this.#snapshot = undefined;
		this.#limits = undefined;
		this.#consumed.clear();
		this.#uncertain.clear();
	}
}
