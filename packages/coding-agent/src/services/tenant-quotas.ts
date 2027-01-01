import { createHash, randomUUID } from "node:crypto";
import {
	kindResolver,
	QUOTA_CATEGORIES,
	type QuotaCategory,
	type QuotaEndpoint,
	type QuotaEvidence,
	type QuotaRow,
	readTenantQuotaSelections,
	SingleAttemptTransport,
} from "@f5-sales-demo/xcsh-f5-core";
import type { SessionManager } from "../session/session-manager";
import type { ContextExecutionSnapshot } from "./context-execution";
import {
	quotaCategoryReply,
	quotaClassification,
	resolveTenantQuotaIntent,
	type TenantQuotaIntent,
} from "./tenant-quota-intent";
import { assertDelegatedRequest } from "./xcsh-delegated-access";
import { deriveTenantFromUrl, XCSH_API_TOKEN, XCSH_API_URL, XCSH_LOGIN_PROFILE, XCSH_NAMESPACE } from "./xcsh-env";

export interface TenantQuotaCheck {
	key: string;
	count: number;
}

export interface TenantQuotaRequest {
	key?: string;
	category?: QuotaCategory;
	count?: number;
	verifyLimits?: boolean;
	inventoryNamespace?: string;
}

export interface TenantQuotaQuery extends TenantQuotaRequest {
	checks?: readonly TenantQuotaCheck[];
	requests?: readonly TenantQuotaRequest[];
	followUp?: boolean;
}

type QuotaSession = Pick<SessionManager, "getSessionId"> &
	Partial<Pick<SessionManager, "getBranch" | "getContextBinding" | "getLeafId" | "appendCustomEntry">>;

const environmentScope = randomUUID();
const observationEntry = "xcsh_quota_observation";
const changedScope = "The XC login profile or conversation changed. Run the quota request again.";

function tenantQuotaScope(snapshot: ContextExecutionSnapshot): string {
	const base = snapshot.environment[XCSH_API_URL];
	const url = base && URL.canParse(base) ? new URL(base) : undefined;
	return createHash("sha256")
		.update(
			JSON.stringify([
				snapshot.authority === "context" ? "context" : environmentScope,
				snapshot.environment[XCSH_LOGIN_PROFILE],
				url ? url.origin + url.pathname.replace(/\/+$/, "") : "",
				snapshot.delegatedTenant?.tenantId,
				snapshot.scimBinding,
			]),
		)
		.digest("hex");
}

export function latestTenantQuotaReport(
	snapshot: ContextExecutionSnapshot,
	owner: QuotaSession,
	chatOnly = false,
	invalidBefore?: string | null,
): TenantQuotaReport | undefined {
	const scope = tenantQuotaScope(snapshot);
	invalidBefore ??= conversationFor(snapshot, owner).invalidBefore;
	for (const entry of owner.getBranch?.().toReversed() ?? []) {
		if (entry.id === invalidBefore) break;
		let value: unknown;
		if (
			entry.type === "message" &&
			entry.message.role === "toolResult" &&
			entry.message.toolName === "xcsh_quotas" &&
			!entry.message.isError
		)
			value = entry.message.details;
		if (!chatOnly && entry.type === "custom" && entry.customType === observationEntry) value = entry.data;
		if (!value || typeof value !== "object") continue;
		const report = value as TenantQuotaReport;
		if (!Array.isArray(report.rows) || !report.usage) continue;
		if (report.contextScope === scope) return report;
		if (report.contextScope) break;
		// The original report format can be reopened from a verified operating-tenant journal.
		if (snapshot.authority === "context" && !snapshot.delegatedTenant) {
			const binding = owner.getContextBinding?.();
			const base = snapshot.environment[XCSH_API_URL];
			if (
				base &&
				binding?.tenant.kind === "operating" &&
				binding.origin.replace(/\/+$/, "") === base.replace(/\/+$/, "") &&
				report.tenant === deriveTenantFromUrl(base)
			)
				return report;
		}
	}
}

export function rememberSlashQuotaReport(owner: QuotaSession, report: TenantQuotaReport): void {
	owner.appendCustomEntry?.(observationEntry, report);
}

function lastQuotaQuery(snapshot: ContextExecutionSnapshot, owner: QuotaSession, state: QuotaConversation) {
	const report = owner.getBranch ? latestTenantQuotaReport(snapshot, owner, false, state.invalidBefore) : undefined;
	const previous: TenantQuotaQuery | undefined = owner.getBranch
		? report && {
				key: report.key,
				category: report.category,
				count: report.count,
				checks: report.checks,
				requests: report.requests?.map(section => section.selection),
				verifyLimits: report.verifyLimits,
				inventoryNamespace: report.inventory?.namespace,
			}
		: state.last;
	const namespace = snapshot.environment[XCSH_NAMESPACE];
	if (!previous || !report || report.targetNamespace === namespace) return previous;
	return {
		...previous,
		inventoryNamespace: undefined,
		requests: previous.requests?.map(({ inventoryNamespace: _namespace, ...selection }) => selection),
	};
}

interface QuotaConversation {
	sessionId: string;
	scope: string;
	namespace?: string;
	pendingQuestion?: string;
	pendingKey?: string;
	invalidBefore?: string | null;
	token?: string;
	last?: TenantQuotaQuery;
	pendingCount?: number;
	admitted?: { snapshot: ContextExecutionSnapshot; question: string; intent: TenantQuotaIntent | undefined };
}

const conversations = new WeakMap<QuotaSession, QuotaConversation>();

function conversationFor(snapshot: ContextExecutionSnapshot, owner: QuotaSession): QuotaConversation {
	const scope = tenantQuotaScope(snapshot);
	const namespace = snapshot.environment[XCSH_NAMESPACE];
	const sessionId = owner.getSessionId();
	const previous = conversations.get(owner);
	const token = snapshot.environment[XCSH_API_TOKEN];
	if (previous?.sessionId === sessionId && previous.scope === scope && previous.token === token) {
		if (previous.namespace !== namespace) {
			previous.namespace = namespace;
			previous.admitted = undefined;
			previous.pendingKey = undefined;
		}
		return previous;
	}
	const current = {
		sessionId,
		scope,
		namespace,
		token,
		invalidBefore: previous?.sessionId === sessionId ? owner.getLeafId?.() : undefined,
	};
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
	commit = true,
): TenantQuotaIntent | undefined {
	const conversation = owner && conversationFor(snapshot, owner);
	const branch = owner?.getBranch?.();
	const previousUser = branch?.findLast(entry => entry.type === "message" && entry.message.role === "user");
	const message = previousUser?.type === "message" && previousUser.message.role === "user" && previousUser.message;
	const previousText =
		message &&
		(typeof message.content === "string"
			? message.content
			: message.content.flatMap(part => (part.type === "text" ? [part.text] : [])).join(""));
	const sameTurn = !branch || previousText === conversation?.pendingQuestion;
	const pending = sameTurn ? conversation?.pendingCount : undefined;
	const categoryReply = sameTurn && conversation?.pendingKey && quotaCategoryReply(question);
	const intent =
		categoryReply && conversation.pendingKey
			? { query: { key: conversation.pendingKey, category: categoryReply } }
			: resolveTenantQuotaIntent(
					question,
					conversation && owner ? lastQuotaQuery(snapshot, owner, conversation) : undefined,
					pending,
					snapshot.environment[XCSH_NAMESPACE],
					owner ? observedQuotaCounters(snapshot, owner) : [],
				);
	if (commit) rememberQuotaIntent(snapshot, owner, question, intent);
	return intent;
}

function observedQuotaCounters(snapshot: ContextExecutionSnapshot, owner: QuotaSession): TenantQuotaRequest[] {
	const state = conversationFor(snapshot, owner);
	return (latestTenantQuotaReport(snapshot, owner, false, state.invalidBefore)?.rows ?? []).map(
		({ key, category }) => ({ key, category }),
	);
}

export function tenantQuotaClassification(snapshot: ContextExecutionSnapshot, owner: QuotaSession, question: string) {
	return quotaClassification(
		question,
		observedQuotaCounters(snapshot, owner),
		snapshot.environment[XCSH_NAMESPACE],
		lastQuotaQuery(snapshot, owner, conversationFor(snapshot, owner)),
	);
}

export function rememberQuotaIntent(
	snapshot: ContextExecutionSnapshot,
	owner: QuotaSession | undefined,
	question: string,
	intent: TenantQuotaIntent | undefined,
): void {
	if (!owner) return;
	const conversation = conversationFor(snapshot, owner);
	conversation.pendingKey = undefined;
	conversation.pendingCount = intent && "pendingCount" in intent ? intent.pendingCount : undefined;
	conversation.pendingQuestion = conversation.pendingCount === undefined ? undefined : question;
	conversation.admitted = { snapshot, question, intent };
}

export function rememberQuotaCategoryClarification(
	snapshot: ContextExecutionSnapshot,
	owner: QuotaSession | undefined,
	question: string,
	key: string,
): void {
	if (!owner) return;
	const conversation = conversationFor(snapshot, owner);
	conversation.pendingKey = key;
	conversation.pendingQuestion = question;
}

export function tenantQuotaToolIntent(
	snapshot: ContextExecutionSnapshot,
	owner: QuotaSession | undefined,
	question: string,
	quotaQuestion = question,
): TenantQuotaIntent | undefined {
	const admitted = owner && conversationFor(snapshot, owner).admitted;
	if (admitted?.snapshot === snapshot && admitted.question === question) return admitted.intent;
	const intent = admitTenantQuotaIntent(snapshot, owner, quotaQuestion, false);
	rememberQuotaIntent(snapshot, owner, question, intent);
	if (owner) conversationFor(snapshot, owner).admitted = undefined;
	return intent;
}

const keyPattern = /^[A-Za-z0-9_./:{}-]+$/;

export interface TenantQuotaInventory {
	namespace: string;
	count?: number;
	more?: boolean;
	status?: number;
}

export interface TenantQuotaReport {
	contextScope?: string;
	requests?: readonly { selection: TenantQuotaRequest; report: TenantQuotaReport; ambiguity?: string }[];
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
	checks?: readonly TenantQuotaCheck[];
	key?: string;
	category?: QuotaCategory;
	inventory?: TenantQuotaInventory;
}

export function validateTenantQuotaQuery(query: TenantQuotaQuery): string | undefined {
	if (query.requests !== undefined) {
		if (
			!Array.isArray(query.requests) ||
			query.requests.length < 2 ||
			query.requests.length > 12 ||
			Object.entries(query).some(([key, value]) => key !== "requests" && value !== undefined)
		)
			return "Provide two to twelve quota requests without other arguments.";
		for (const request of query.requests) {
			if (
				!request ||
				typeof request !== "object" ||
				Object.keys(request).some(
					key => !["key", "category", "count", "verifyLimits", "inventoryNamespace"].includes(key),
				) ||
				(!request.category && !request.key)
			)
				return "Choose a category or exact quota key for each request.";
			const invalid = validateTenantQuotaQuery(request);
			if (invalid) return invalid;
		}
		return;
	}
	if (query.checks !== undefined) {
		if (
			query.key !== undefined ||
			query.count !== undefined ||
			query.followUp ||
			query.inventoryNamespace !== undefined ||
			(query.category && query.category !== "objects") ||
			query.checks.length < 2 ||
			new Set(query.checks.map(check => check.key)).size !== query.checks.length ||
			query.checks.some(check => !keyPattern.test(check.key))
		)
			return "Provide distinct exact object quota keys for the capacity checks.";
		if (query.checks.some(check => !Number.isSafeInteger(check.count) || check.count < 1))
			return "Use a positive safe integer for each requested object count.";
	}

	if (query.key !== undefined && (typeof query.key !== "string" || !keyPattern.test(query.key)))
		return "Which exact quota key should I check?";
	if (query.category !== undefined && !QUOTA_CATEGORIES.includes(query.category))
		return "Choose objects, resources, or apis for the quota category.";
	if (query.count !== undefined && (!Number.isSafeInteger(query.count) || query.count < 1))
		return "Use a positive safe integer for the requested object count.";
	if (!query.followUp && query.count !== undefined && (!query.key || (query.category && query.category !== "objects")))
		return "Which exact object quota key should I check for that quantity?";
	if (query.verifyLimits !== undefined && typeof query.verifyLimits !== "boolean")
		return "Choose whether to compare configured limits.";
	if (
		query.inventoryNamespace !== undefined &&
		(!query.key ||
			(query.category && query.category !== "objects") ||
			typeof query.inventoryNamespace !== "string" ||
			!/^[\w.-]+$/.test(query.inventoryNamespace) ||
			query.inventoryNamespace === "." ||
			query.inventoryNamespace === "..")
	)
		return "Provide an exact object kind and one namespace for the inventory lookup.";
}

export async function queryTenantQuotas(
	snapshot: ContextExecutionSnapshot,
	input: TenantQuotaQuery,
	owner?: QuotaSession,
	signal?: AbortSignal,
	isCurrent: () => boolean = () => true,
): Promise<{ report: TenantQuotaReport } | { clarification: string; pendingKey?: string }> {
	const invalidInput = validateTenantQuotaQuery(input);
	if (invalidInput) return { clarification: invalidInput };

	const env = snapshot.environment;
	const apiBase = env[XCSH_API_URL]?.replace(/\/+$/, "") ?? "";
	const token = env[XCSH_API_TOKEN];
	const origin = URL.canParse(apiBase) ? new URL(apiBase).origin : "";
	const delegated = snapshot.delegatedTenant;
	const conversation = owner && conversationFor(snapshot, owner);
	const previous = conversation && owner && lastQuotaQuery(snapshot, owner, conversation);
	let query = input;
	if (input.followUp && previous) {
		if ((previous.checks || previous.requests) && !input.key && (!input.category || input.count !== undefined))
			return { clarification: "Which exact object quota key should I check?" };
		const newSelection =
			(input.key !== undefined && input.key !== previous.key) ||
			(input.category !== undefined && input.category !== previous.category);
		query = newSelection
			? { ...input, followUp: false }
			: { key: previous.key, category: previous.category, count: previous.count, ...input, followUp: false };
	}
	if (query.followUp) return { clarification: "Which quota and quantity should I check in the active tenant?" };
	if (query.count !== undefined || query.checks) query = { ...query, category: query.category ?? "objects" };
	if (query.inventoryNamespace !== undefined) query = { ...query, category: query.category ?? "objects" };
	const invalidQuery = validateTenantQuotaQuery(query);
	if (invalidQuery) return { clarification: invalidQuery };

	const selections = query.requests?.map(normalizeQuotaSelection) ?? [query];
	const inventoryPaths = new Map<TenantQuotaRequest, string>();
	for (const selection of selections) {
		if (selection.inventoryNamespace === undefined) continue;
		const path = quotaInventoryPath(selection);
		if (!path) return { clarification: "Which namespaced catalog object kind should I list for inventory?" };
		inventoryPaths.set(selection, path);
	}
	if (!isCurrent()) return { clarification: changedScope };

	const transport =
		origin && token
			? new SingleAttemptTransport(token, signal, url => {
					if (!isCurrent()) throw new Error(changedScope);
					if (delegated) assertDelegatedRequest(apiBase, url);
				})
			: undefined;
	const keys = query.checks?.map(check => check.key);
	const evidence = await readTenantQuotaSelections(
		apiBase,
		transport,
		selections.map(selection => ({
			...selection,
			keys,
		})),
		signal,
	);
	signal?.throwIfAborted();
	if (!isCurrent()) return { clarification: changedScope };

	const inventories = new Map<string, TenantQuotaInventory>();
	const sections = [];
	for (const [index, selection] of selections.entries()) {
		const path = inventoryPaths.get(selection);
		let inventory = path ? inventories.get(path) : undefined;
		if (path && selection.inventoryNamespace && !inventory) {
			inventory = { namespace: selection.inventoryNamespace };
			try {
				const response = await transport?.request({ method: "GET", url: apiBase + path, signal });
				inventory.status = response?.httpStatus;
				if (response?.httpStatus === 200 && Array.isArray(response.body?.items)) {
					inventory.count = response.body.items.length;
					inventory.more = Boolean(
						response.body.next_page_token || response.body.continue || response.body.has_more,
					);
				}
			} catch {
				signal?.throwIfAborted();
			}
			if (!isCurrent()) return { clarification: changedScope };
			inventories.set(path, inventory);
		}
		const section = buildQuotaReport(snapshot, evidence[index], selection, inventory, query.checks);
		if (section.ambiguity && !query.requests) return { clarification: section.ambiguity, pendingKey: selection.key };
		sections.push({ selection, ...section });
	}

	let report = sections[0].report;
	if (query.requests) {
		const rows = new Map<string, QuotaRow>();
		for (const section of sections) {
			for (const row of section.report.rows) {
				const id = JSON.stringify([row.category, row.key]);
				if (row.comparison || !rows.has(id)) rows.set(id, row);
			}
		}
		report = {
			contextScope: report.contextScope,
			tenant: report.tenant,
			targetNamespace: report.targetNamespace,
			observedAt: report.observedAt,
			usage: report.usage,
			limits: evidence.find(item => item.limits)?.limits,
			completeness:
				sections.every(section => section.report.completeness === report.completeness) &&
				!sections.some(section => section.ambiguity)
					? report.completeness
					: "Partial quota data",
			missingCategories: [...new Set(evidence.flatMap(item => item.missingCategories))],
			rows: [...rows.values()],
			requests: sections,
		};
	}
	if (
		conversation &&
		owner &&
		origin &&
		conversations.get(owner) === conversation &&
		owner.getSessionId() === conversation.sessionId
	) {
		conversation.last = query;
		conversation.pendingCount = undefined;
	}
	return { report };
}

function normalizeQuotaSelection(selection: TenantQuotaRequest): TenantQuotaRequest {
	return selection.count !== undefined || selection.inventoryNamespace !== undefined
		? { ...selection, category: selection.category ?? "objects" }
		: selection;
}

function quotaInventoryPath(selection: TenantQuotaRequest): string | undefined {
	if (selection.category !== "objects" || !selection.key || !selection.inventoryNamespace) return;
	try {
		const path = kindResolver.resolveKind(selection.key).paths.list;
		if (path.includes("{namespace}"))
			return path.replaceAll("{namespace}", encodeURIComponent(selection.inventoryNamespace));
	} catch {
		// Inventory requires a verified namespaced catalog route.
	}
}

function buildQuotaReport(
	snapshot: ContextExecutionSnapshot,
	evidence: QuotaEvidence,
	query: TenantQuotaRequest,
	inventory?: TenantQuotaInventory,
	checks?: readonly TenantQuotaCheck[],
): { report: TenantQuotaReport; ambiguity?: string } {
	const apiBase = snapshot.environment[XCSH_API_URL] ?? "";
	const origin = URL.canParse(apiBase) ? new URL(apiBase).origin : "";
	const keys = checks && new Set(checks.map(check => check.key));
	const categories = query.category ? [query.category] : QUOTA_CATEGORIES;
	let rows = categories.flatMap(category =>
		[...evidence.rows[category].values()]
			.filter(row => (keys ? keys.has(row.key) : query.key === undefined || row.key === query.key))
			.sort((a, b) => a.key.localeCompare(b.key)),
	);
	const ambiguity =
		query.key && !query.category && rows.length > 1
			? `Which category should I use for ${query.key}: ${rows.map(row => row.category).join(", ")}?`
			: undefined;
	if (ambiguity) rows = [];

	const unknown = rows.filter(row =>
		row.category === "apis"
			? row.rate == null || row.burst == null || row.unit == null
			: row.used == null || row.maximum == null,
	).length;
	const absent = evidence.missingCategories.filter(category => categories.includes(category));
	const completeness =
		evidence.usage.status !== 200
			? "Usage unavailable"
			: absent.length ||
					unknown ||
					(inventory !== undefined && inventory.count === undefined) ||
					(query.key && rows.length === 0) ||
					(keys && rows.length < keys.size)
				? "Partial quota data"
				: "Complete for the returned counters";
	return {
		ambiguity,
		report: {
			contextScope: tenantQuotaScope(snapshot),
			tenant:
				snapshot.delegatedTenant?.tenantId ??
				deriveTenantFromUrl(apiBase) ??
				(origin ? new URL(origin).hostname : "no active tenant"),
			targetNamespace: snapshot.environment[XCSH_NAMESPACE],
			observedAt: evidence.observedAt,
			completeness,
			rows,
			missingCategories: absent,
			usage: evidence.usage,
			limits: evidence.limits,
			verifyLimits: query.verifyLimits,
			count: query.count,
			...(checks ? { checks } : {}),
			key: query.key,
			category: query.category,
			inventory,
		},
	};
}

export function endpointStatus(endpoint: QuotaEndpoint): string {
	return endpoint.status !== undefined ? `HTTP ${endpoint.status}` : (endpoint.failure ?? "unknown");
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
					throw new Error("Usage: /quotas [KEY] [--category objects|resources|apis] [--count N]");
				query.key = part;
		}
	}
	return query;
}
