import {
	kindResolver,
	QUOTA_CATEGORIES,
	type QuotaCategory,
	type QuotaEndpoint,
	type QuotaRow,
	quotaHeadroom,
	readTenantQuotas,
	SingleAttemptTransport,
} from "@f5-sales-demo/xcsh-f5-core";
import type { ContextExecutionSnapshot } from "./context-execution";
import { resolveTenantQuotaIntent, type TenantQuotaIntent } from "./tenant-quota-intent";
import { assertDelegatedRequest } from "./xcsh-delegated-access";
import { deriveTenantFromUrl, XCSH_API_TOKEN, XCSH_API_URL, XCSH_NAMESPACE } from "./xcsh-env";

export interface TenantQuotaQuery {
	key?: string;
	category?: QuotaCategory;
	count?: number;
	followUp?: boolean;
	verifyLimits?: boolean;
	inventoryNamespace?: string;
}

interface QuotaSession {
	getSessionId(): string;
}

interface QuotaConversation {
	sessionId: string;
	scope: string;
	last?: TenantQuotaQuery;
	pendingCount?: number;
	admitted?: { snapshot: ContextExecutionSnapshot; question: string; intent: TenantQuotaIntent | undefined };
}

const conversations = new WeakMap<QuotaSession, QuotaConversation>();

function conversationFor(snapshot: ContextExecutionSnapshot, owner: QuotaSession): QuotaConversation {
	const base = snapshot.environment[XCSH_API_URL];
	const url = base && URL.canParse(base) ? new URL(base) : undefined;
	const scope = JSON.stringify([
		url ? url.origin + url.pathname.replace(/\/+$/, "") : "",
		snapshot.delegatedTenant?.tenantId,
	]);
	const sessionId = owner.getSessionId();
	const previous = conversations.get(owner);
	if (previous?.sessionId === sessionId && previous.scope === scope) return previous;
	const current = { sessionId, scope };
	conversations.set(owner, current);
	return current;
}

export function updateTenantQuotaScope(snapshot: ContextExecutionSnapshot, owner: QuotaSession): void {
	if (conversations.has(owner)) conversationFor(snapshot, owner);
}

export function admitTenantQuotaIntent(
	snapshot: ContextExecutionSnapshot,
	owner: QuotaSession | undefined,
	question: string,
): TenantQuotaIntent | undefined {
	const conversation = owner && conversationFor(snapshot, owner);
	const intent = resolveTenantQuotaIntent(
		question,
		conversation?.last,
		conversation?.pendingCount,
		snapshot.environment[XCSH_NAMESPACE],
	);
	if (conversation) {
		conversation.pendingCount = intent && "pendingCount" in intent ? intent.pendingCount : undefined;
		conversation.admitted = { snapshot, question, intent };
	}
	return intent;
}

export function tenantQuotaToolIntent(
	snapshot: ContextExecutionSnapshot,
	owner: QuotaSession | undefined,
	question: string,
): TenantQuotaIntent | undefined {
	const admitted = owner && conversationFor(snapshot, owner).admitted;
	if (admitted?.snapshot === snapshot && admitted.question === question) return admitted.intent;
	const intent = admitTenantQuotaIntent(snapshot, owner, question);
	if (owner) conversationFor(snapshot, owner).admitted = undefined;
	return intent;
}

const keyPattern = /^[A-Za-z0-9_./:{}-]+$/;

export interface TenantQuotaReport {
	tenant: string;
	targetNamespace?: string;
	observedAt: string;
	completeness: string;
	rows: QuotaRow[];
	missingCategories?: QuotaCategory[];
	usage: QuotaEndpoint;
	limits?: QuotaEndpoint;
	verifyLimits?: boolean;
	count?: number;
	key?: string;
	category?: QuotaCategory;
	inventory?: { namespace: string; count?: number; more?: boolean; status?: number };
}

export function quotaIsTight(row: QuotaRow, remaining: number): boolean {
	return (row.category === "objects" && remaining <= 2) || remaining <= (row.maximum ?? 0) * 0.1;
}

export function quotaObjectPressure(rows: readonly QuotaRow[]) {
	const objects = rows.filter(row => row.category === "objects");
	let available = 0;
	let uncapped = 0;
	let unknown = 0;
	const ordered = objects
		.flatMap(row => {
			const remaining = row.comparison?.outcome === "conflict" ? undefined : quotaHeadroom(row);
			if (remaining !== undefined) {
				if (quotaIsTight(row, remaining)) return [{ row, remaining }];
				available++;
			} else if (row.maximum === -1 && row.comparison?.outcome !== "conflict") {
				uncapped++;
			} else {
				unknown++;
			}
			return [];
		})
		.sort((a, b) => a.remaining - b.remaining || a.row.key.localeCompare(b.row.key));
	return {
		exhausted: ordered.filter(item => item.remaining === 0).map(item => item.row),
		tight: ordered.filter(item => item.remaining > 0).map(item => item.row),
		available,
		uncapped,
		unknown,
	};
}

export function validateTenantQuotaQuery(query: TenantQuotaQuery): string | undefined {
	if (query.key !== undefined && !keyPattern.test(query.key)) return "Which exact quota key should I check?";
	if (query.category !== undefined && !QUOTA_CATEGORIES.includes(query.category))
		return "Choose objects, resources, or apis for the quota category.";
	if (query.count !== undefined && (!Number.isSafeInteger(query.count) || query.count < 1))
		return "Use a positive safe integer for the requested object count.";
	if (!query.followUp && query.count !== undefined && (!query.key || (query.category && query.category !== "objects")))
		return "Which exact object quota key should I check for that quantity?";
	if (query.inventoryNamespace !== undefined && (!query.key || !/^[\w.-]+$/.test(query.inventoryNamespace)))
		return "Provide an exact object kind and one namespace for the inventory lookup.";
}

export async function queryTenantQuotas(
	snapshot: ContextExecutionSnapshot,
	input: TenantQuotaQuery,
	owner?: QuotaSession,
	signal?: AbortSignal,
): Promise<{ report: TenantQuotaReport } | { clarification: string }> {
	const invalidInput = validateTenantQuotaQuery(input);
	if (invalidInput) return { clarification: invalidInput };

	const env = snapshot.environment;
	const apiBase = env[XCSH_API_URL]?.replace(/\/+$/, "") ?? "";
	const token = env[XCSH_API_TOKEN];
	const origin = URL.canParse(apiBase) ? new URL(apiBase).origin : "";
	const delegated = snapshot.delegatedTenant;
	const conversation = owner && conversationFor(snapshot, owner);
	const previous = conversation?.last;
	let query = input;
	if (input.followUp && previous) {
		const newSelection =
			(input.key !== undefined && input.key !== previous.key) ||
			(input.category !== undefined && input.category !== previous.category);
		query = newSelection
			? { ...input, followUp: false }
			: { key: previous.key, category: previous.category, count: previous.count, ...input, followUp: false };
	}
	if (query.followUp) return { clarification: "Which quota and quantity should I check in the active tenant?" };
	if (query.count !== undefined) query = { ...query, category: query.category ?? "objects" };
	if (query.inventoryNamespace !== undefined) query = { ...query, category: query.category ?? "objects" };
	const invalidQuery = validateTenantQuotaQuery(query);
	if (invalidQuery) return { clarification: invalidQuery };

	let inventoryPath: string | undefined;
	if (query.inventoryNamespace !== undefined) {
		try {
			if (query.category === "objects" && query.key) {
				const path = kindResolver.resolveKind(query.key).paths.list;
				if (path.includes("{namespace}"))
					inventoryPath = path.replaceAll("{namespace}", encodeURIComponent(query.inventoryNamespace));
			}
		} catch {
			// Inventory requires a verified namespaced catalog route.
		}
		if (!inventoryPath) return { clarification: "Which namespaced catalog object kind should I list for inventory?" };
	}

	const transport =
		origin && token
			? new SingleAttemptTransport(
					token,
					signal,
					delegated ? url => assertDelegatedRequest(apiBase, url) : undefined,
				)
			: undefined;
	const evidence = await readTenantQuotas(apiBase, transport, { ...query, signal });
	signal?.throwIfAborted();
	const categories = query.category ? [query.category] : QUOTA_CATEGORIES;
	const rows = categories.flatMap(category =>
		[...evidence.rows[category].values()]
			.filter(row => query.key === undefined || row.key === query.key)
			.sort((a, b) => a.key.localeCompare(b.key)),
	);
	if (query.key && !query.category && new Set(rows.map(row => row.category)).size > 1)
		return {
			clarification: `Which category should I use for ${query.key}: ${rows.map(row => row.category).join(", ")}?`,
		};

	let inventory: TenantQuotaReport["inventory"];
	if (query.inventoryNamespace && inventoryPath) {
		inventory = { namespace: query.inventoryNamespace };
		try {
			const response = await transport?.request({ method: "GET", url: apiBase + inventoryPath });
			inventory.status = response?.httpStatus;
			if (response?.httpStatus === 200 && Array.isArray(response.body?.items)) {
				inventory.count = response.body.items.length;
				inventory.more = Boolean(response.body.next_page_token || response.body.continue || response.body.has_more);
			}
		} catch {
			signal?.throwIfAborted();
		}
	}

	const unknown = rows.filter(row =>
		row.category === "apis"
			? row.rate == null || row.burst == null || row.unit == null
			: row.used == null || row.maximum == null,
	).length;
	const absent = evidence.missingCategories.filter(category => categories.includes(category));
	const completeness =
		evidence.usage.status !== 200
			? "Usage unavailable"
			: absent.length || unknown || (query.key && rows.length === 0)
				? "Partial quota data"
				: "Complete for the returned counters";
	if (
		owner &&
		conversation &&
		origin &&
		conversations.get(owner) === conversation &&
		owner.getSessionId() === conversation.sessionId
	) {
		conversation.last = query;
		conversation.pendingCount = undefined;
	}
	return {
		report: {
			tenant:
				delegated?.tenantId ??
				deriveTenantFromUrl(apiBase) ??
				(origin ? new URL(origin).hostname : "no active tenant"),
			targetNamespace: env[XCSH_NAMESPACE],
			observedAt: evidence.observedAt,
			completeness,
			rows,
			missingCategories: absent,
			usage: evidence.usage,
			limits: evidence.limits,
			verifyLimits: query.verifyLimits,
			count: query.count,
			key: query.key,
			category: query.category,
			inventory,
		},
	};
}

function showNumber(value?: number | null): string {
	return value == null ? "unknown" : String(value);
}

function formatRow(row: QuotaRow): string {
	if (row.category === "apis")
		return `${row.key} · rate ${showNumber(row.rate)} ${row.unit ?? "(unit unknown)"} · burst ${showNumber(row.burst)}`;
	const limit = row.maximum === -1 ? "No finite limit reported" : showNumber(row.maximum);
	const used = `${row.key} · used ${showNumber(row.used)} · limit ${limit}`;
	return row.category === "objects" ? `${used} · remaining ${showNumber(quotaHeadroom(row))}` : used;
}

export function endpointStatus(endpoint: QuotaEndpoint): string {
	return endpoint.status !== undefined ? `HTTP ${endpoint.status}` : (endpoint.failure ?? "unknown");
}

export function formatTenantQuotaScope(report: TenantQuotaReport): string[] {
	return [
		`Tenant ${report.tenant} · tenant-wide`,
		...(report.targetNamespace ? [`Selected namespace ${report.targetNamespace}`] : []),
		`Observed ${report.observedAt} · ${report.completeness}`,
	];
}

function formatCapacity(report: TenantQuotaReport): string[] {
	if (report.count === undefined) return [];
	const remaining = quotaHeadroom(report.rows[0]);
	const verdict =
		remaining === undefined ? "Capacity unknown" : remaining >= report.count ? "Fits" : "Insufficient capacity";
	return [`${verdict} · requested ${report.count}`];
}

export function formatInventory(report: TenantQuotaReport): string[] {
	if (!report.inventory) return [];
	const { namespace, count, more, status } = report.inventory;
	return [
		count === undefined
			? `Namespace inventory for ${namespace} · unavailable${status ? ` (HTTP ${status})` : ""}${status === 403 ? " · access denied" : ""}`
			: `Namespace inventory for ${namespace} · ${count} visible on the returned page${more ? " · more pages available" : ""}`,
	];
}

export function formatComparison(report: TenantQuotaReport): string[] {
	if (!report.verifyLimits || !report.limits) return [];
	const row = report.key ? report.rows[0] : undefined;
	const comparison = row?.comparison;
	const outcome =
		comparison?.outcome === "agrees"
			? "Comparison verified"
			: comparison?.outcome === "conflict"
				? "Comparison unverified · endpoints disagree"
				: "Comparison unverified";
	const withMaximum = row && row.category !== "apis";
	const usage = withMaximum ? ` · maximum ${showNumber(comparison?.usageMaximum)}` : "";
	const configured = withMaximum ? ` · maximum ${showNumber(comparison?.configuredMaximum)}` : "";
	return [
		outcome,
		`Usage endpoint · ${endpointStatus(report.usage)}${usage}`,
		`Limits endpoint · ${endpointStatus(report.limits)}${configured}`,
	];
}

export function formatTenantQuotaDetails(report: TenantQuotaReport, includeScope = false): string {
	const lines = [
		...(includeScope
			? [...formatTenantQuotaScope(report), ...formatCapacity(report), ...formatInventory(report), ""]
			: []),
		...(report.verifyLimits
			? formatComparison(report)
			: [
					`Usage endpoint · ${endpointStatus(report.usage)}`,
					...(report.limits ? [`Limits endpoint · ${endpointStatus(report.limits)}`] : []),
				]),
	];
	for (const category of QUOTA_CATEGORIES) {
		const rows = report.rows.filter(row => row.category === category);
		if (rows.length) lines.push("", category[0].toUpperCase() + category.slice(1), ...rows.map(formatRow));
	}
	return lines.join("\n");
}

export function formatTenantQuotaSummary(report: TenantQuotaReport): string {
	const lines = formatTenantQuotaScope(report);
	if (report.key) {
		const row = report.rows[0];
		lines.push(...formatCapacity(report));
		const unavailable = report.usage.status === 200 ? "quota counter unavailable" : "quota counter could not be read";
		lines.push(row ? formatRow(row) : `${report.key} · ${unavailable}`);
		lines.push(...formatComparison(report));
	} else {
		if (report.usage.status !== 200) {
			lines.push(`Usage endpoint · ${endpointStatus(report.usage)}`);
		} else {
			lines.push(
				QUOTA_CATEGORIES.filter(category => !report.category || report.category === category)
					.map(category => {
						const label = category === "apis" ? "API limits" : category;
						return report.missingCategories?.includes(category)
							? `${label} unavailable`
							: `${report.rows.filter(row => row.category === category).length} ${label}`;
					})
					.join(" · "),
			);
		}
		const { exhausted, tight, available, uncapped, unknown } = quotaObjectPressure(report.rows);
		if (exhausted.length || tight.length) {
			lines.push(`${exhausted.length} exhausted · ${tight.length} tight`);
			if (exhausted.length) lines.push("Exhausted object quota counters", ...exhausted.map(formatRow));
			if (tight.length) lines.push("Tight object quota counters", ...tight.map(formatRow));
		}
		if (available || uncapped || unknown)
			lines.push(`Other object quotas · ${available} available · ${unknown} unknown · ${uncapped} no finite cap`);
	}
	lines.push(...formatInventory(report));
	return lines.join("\n");
}

export function parseTenantQuotaArgs(args: string): TenantQuotaQuery {
	const tokens = args.trim().split(/\s+/).filter(Boolean);
	const query: TenantQuotaQuery = {};
	for (let index = 0; index < tokens.length; index++) {
		const part = tokens[index];
		switch (part) {
			case "--category":
				query.category = (tokens[++index] ?? "") as QuotaCategory;
				break;
			case "--count": {
				const raw = tokens[++index] ?? "";
				query.count = /^\d+$/.test(raw) ? Number(raw) : Number.NaN;
				break;
			}
			default:
				if (query.key || part.startsWith("-"))
					throw new Error("Usage: /tenant-quotas [KEY] [--category objects|resources|apis] [--count N]");
				query.key = part;
		}
	}
	return query;
}
