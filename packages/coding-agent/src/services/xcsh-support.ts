import { SECRET_ENV_PATTERNS } from "@f5-sales-demo/pi-utils";
import supportForm from "../internal-urls/console-support-form.generated.json";
import { apiFields, hasContinuation, safeApiText, stripApiTerminalControls } from "../tools/xcsh-api-presentation";
import { type ContextExecutionSnapshot, isUnchangedConsoleExecution } from "./context-execution";
import { type FetchFn, XCSHApiClient } from "./xcsh-api-client";
import { deriveTenantFromUrl, XCSH_API_TOKEN, XCSH_API_URL } from "./xcsh-env";
import { isNamespaceName } from "./xcsh-namespace";

export const supportWorkspaces = supportForm.workspaces;
export const supportTypes: Readonly<Record<string, readonly string[]>> = supportForm.types;
export const supportPriorities = supportForm.priorities;
export const supportTimezones = supportForm.timezones;
export type SupportWorkspace = (typeof supportWorkspaces)[number];
export type SupportScope = "standard" | "admin";

export interface SupportDraft {
	workspace: string;
	namespace?: string;
	type: string;
	topic: string;
	priority: string;
	subject: string;
	productData: string;
	timeline?: string;
	ongoing?: boolean;
	timezone?: string;
	additionalDetails?: string;
}

export type SupportFilter = "all" | "active" | "closed";

export type SupportQuery =
	| { action: "list"; scope?: SupportScope; filter?: SupportFilter; search?: string }
	| { action: "get"; caseId: string }
	| { action: "comments"; objectName: string; createdUntilTimestamp?: string; tenantId?: string }
	| ({ action: "draft" } & SupportDraft);

export interface SupportCase {
	caseId?: string;
	objectName?: string;
	tenantId?: string;
	subject?: string;
	status?: string;
	priority?: string;
	type?: string;
	topic?: string;
	author?: string;
	workspace?: string;
	namespace?: string;
	namespaceUid?: string;
	createdAt?: string;
	updatedAt?: string;
}

export interface SupportComment {
	id?: string;
	author?: string;
	f5Author?: true;
	createdAt?: string;
	text?: string;
	attachments: number;
}

/** Original reply text kept in local views and outside serialized tool and analysis results. */
export type SupportReplyText = WeakMap<SupportComment, string>;

type NamespaceEligibility = "omitted" | "verified" | "unverified";
interface NamespaceChoices {
	names: readonly string[];
	eligibility: NamespaceEligibility;
}

export type SupportResult =
	| {
			action: "list";
			tenant: string;
			scope: SupportScope;
			filter: SupportFilter;
			search?: string;
			cases: SupportCase[];
			partial: boolean;
	  }
	| {
			action: "get";
			tenant: string;
			case: SupportCase;
			description?: string;
			productData?: string;
			timeline?: string;
			ongoing?: boolean;
			timezone?: string;
	  }
	| {
			action: "comments";
			tenant: string;
			objectName: string;
			until: string;
			comments: SupportComment[];
			partial: boolean;
			oldest?: string;
	  }
	| { action: "draft"; tenant: string; draft: SupportDraft; namespaceEligibility: NamespaceEligibility };

export type SupportDetail = Extract<SupportResult, { action: "get" }>;
export type SupportCommentPage = Extract<SupportResult, { action: "comments" }>;

export type SupportList = Extract<SupportResult, { action: "list" }>;
export interface SupportTicketSelection {
	tenant: string;
	item: SupportCase;
}

export type SupportListOutcome =
	| { status: "loaded"; list: SupportList }
	| { status: "denied" | "failed"; message: string }
	| { status: "cancelled" };

export class SupportAccessDeniedError extends Error {}

const basePath = "/api/web/namespaces/system";
const segment = /^[\w.-]{1,256}$/;
const reserved = new Set(["system", "shared", "default"]);
type Settings = Parameters<typeof isUnchangedConsoleExecution>[0];
type Fields = NonNullable<ReturnType<typeof apiFields>>;

function exactId(id: string, label: string): string {
	if (!segment.test(id) || id === "." || id === "..") throw new Error(`Provide an exact ${label}.`);
	return encodeURIComponent(id);
}

export function supportUtcTimestamp(value: unknown): value is string {
	if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/.test(value)) return false;
	const time = new Date(value);
	return !Number.isNaN(time.valueOf()) && time.toISOString().slice(0, 19) === value.slice(0, 19);
}

export function supportHasErrors(body: Fields) {
	return body.errors !== undefined && (!Array.isArray(body.errors) || body.errors.length > 0);
}

const statusAliases = { ONHOLD: "On Hold" };
const topicAliases = {
	ACCOUNT: "Account / IAM",
	RMA: "Return Merchandise Authorization",
	OTHERS: "Other",
	PUBLIC_IPV6: "Public IPv6",
	PUBLIC_DUALSTACK_IP: "Public Dual-Stack IP",
};
const workspaceAliases = {
	BILLING: "Usage & Billing",
	BOT_DEFENSE: "Bot and Risk Management",
	CLIENT_SIDE_DEFENSE: "Client-Side Defense",
	WEB_APP_AND_API_PROTECTION: "Web App & API Protection",
	LOAD_BALANCERS: "Multi-Cloud App Connect",
	CLOUD_AND_EDGE_SITES: "Multi-Cloud Network Connect",
	DDOS_AND_TRANSIT_SERVICES: "Routed DDoS",
	CDN: "Content Delivery Network",
};
const labelKey = (value: string) =>
	value
		.toUpperCase()
		.replaceAll("&", "AND")
		.replace(/[^A-Z0-9]/g, "");

function supportLabel(
	value: string | undefined,
	prefix: RegExp,
	labels: readonly string[] = [],
	aliases: Readonly<Record<string, string>> = {},
): string | undefined {
	if (!value) return;
	const key = value.replace(prefix, "");
	if (key === "UNKNOWN" || key === "UNSPECIFIED") return;
	const label = labels.find(label => labelKey(label) === labelKey(key));
	if (label) return label;
	if (Object.hasOwn(aliases, key)) return aliases[key];
	if (!/^[A-Z][A-Z0-9_]+$/.test(key)) return value;
	return key
		.toLowerCase()
		.replaceAll("_", " ")
		.replace(/(^| )([a-z])/g, (_, space, letter) => space + letter.toUpperCase());
}

function supportTime(value?: string) {
	return (value && Date.parse(value)) || 0;
}

// XC comment cursors can carry nanoseconds. Date.parse alone rounds distinct cursors to the same millisecond.
export function compareSupportTime(left?: string, right?: string): number {
	const key = (value: string) => value.slice(0, 19) + (value.slice(20, -1) || "").padEnd(9, "0");
	if (supportUtcTimestamp(left) && supportUtcTimestamp(right)) return key(left).localeCompare(key(right));
	return supportTime(left) - supportTime(right);
}

const supportSearchDetails = new WeakMap<SupportCase, string>();

function normalizeSupportSearch(text: string): string {
	return text
		.normalize("NFKD")
		.replace(/\p{M}/gu, "")
		.toLowerCase()
		.replace(/[^\p{L}\p{N}]+/gu, " ")
		.trim();
}

export function supportMatchesSearch(item: SupportCase, search?: string): boolean {
	if (!search?.trim()) return true;
	const terms = normalizeSupportSearch(search);
	if (!terms) return false;
	const text = normalizeSupportSearch([...Object.values(item), supportSearchDetails.get(item)].join(" "));
	return terms.split(" ").every(term => text.includes(term));
}

export function supportMatchesFilter(item: SupportCase, filter: SupportFilter): boolean {
	if (filter === "all") return true;
	const status = item.status?.toLowerCase();
	if (filter === "closed") return status === "closed" || status === "solved" || status === "resolved";
	return (
		!!status && ["new", "open", "pending", "hold", "on hold", "on-hold", "in progress", "active"].includes(status)
	);
}

export class SupportService {
	readonly #apiUrl: string;
	readonly #token?: string;
	readonly #secrets: string[];
	readonly #tenant: string;
	readonly #tenantId?: string;

	constructor(
		private readonly settings: Settings,
		private readonly snapshot: ContextExecutionSnapshot,
		private readonly fetch?: FetchFn,
	) {
		const env = snapshot.environment;
		const base = env[XCSH_API_URL]?.replace(/\/+$/, "") ?? "";
		this.#apiUrl = base;
		this.#token = env[XCSH_API_TOKEN];
		this.#tenantId = snapshot.delegatedTenant?.tenantId;
		this.#tenant = snapshot.delegatedTenant?.routeName ?? deriveTenantFromUrl(base) ?? "active context";
		this.#secrets = Object.entries(env)
			.filter(
				([key, value]) =>
					value &&
					(key === XCSH_API_TOKEN || snapshot.sensitiveKeys.includes(key) || SECRET_ENV_PATTERNS.test(key)),
			)
			.map(([, value]) => value)
			.sort((a, b) => b.length - a.length);
	}

	get tenant(): string {
		return this.#tenant;
	}

	assertCurrent(signal?: AbortSignal) {
		signal?.throwIfAborted();
		if (!isUnchangedConsoleExecution(this.settings, this.snapshot))
			throw new Error("The XC login profile changed. Open Support again in the active context.");
	}

	caseTenant(item: SupportCase): string | undefined {
		return this.#tenantId ?? item.tenantId ?? deriveTenantFromUrl(this.#apiUrl) ?? undefined;
	}

	async verifyNamespace(item: SupportCase, name: string, signal: AbortSignal) {
		const result = await this.client().readNamespace(name, signal, this.caseTenant(item));
		return !!result && (item.namespaceUid === undefined || result.uid === item.namespaceUid);
	}

	#assertApiUrl() {
		const url = URL.canParse(this.#apiUrl) ? new URL(this.#apiUrl) : undefined;
		if (url?.protocol !== "https:" || url.username || url.password || url.search || url.hash)
			throw new Error("Select a configured F5 Distributed Cloud login profile to use Support.");
	}

	client() {
		this.#assertApiUrl();
		if (!this.#token) throw new Error("The active XC login profile has no API credential for Support reads.");
		return new XCSHApiClient({
			apiUrl: this.#apiUrl,
			apiToken: this.#token,
			delegatedTenant: this.snapshot.delegatedTenant,
			fetch: this.fetch,
		});
	}

	redact(value: unknown): string | undefined {
		if (typeof value !== "string") return;
		let text = value;
		for (const secret of this.#secrets) text = text.replaceAll(secret, "[Redacted]");
		return safeApiText(text) || undefined;
	}

	#id(value: unknown): string | undefined {
		if (typeof value !== "string" || !segment.test(value) || value === "." || value === "..") return;
		return this.redact(value) === value ? value : undefined;
	}

	matchesTenant(...values: unknown[]): boolean {
		const identifiers = values.filter(value => value != null && value !== "");
		const expected = this.#tenantId ?? identifiers[0];
		return identifiers.every(value => typeof value === "string" && segment.test(value) && value === expected);
	}

	#case(row: Fields, spec: Fields | undefined, envelopeTenant?: unknown): SupportCase | undefined {
		const metadata = apiFields(row.metadata);
		const systemMetadata = apiFields(row.system_metadata);
		const authorities = [envelopeTenant, row.tenant, metadata?.tenant, systemMetadata?.tenant];
		// The HTTPS route binds operating reads. XC object metadata can use an opaque
		// tenant ID that differs from the console hostname's first label.
		if (!this.matchesTenant(...authorities)) return;
		const tenantId = authorities.find((value): value is string => typeof value === "string" && value !== "");
		const objectName = this.#id(row.name ?? metadata?.name);
		const caseId = this.#id(spec?.tp_id);
		if (!objectName && !caseId) return;
		const references = Array.isArray(spec?.namespace) ? spec.namespace : [];
		const reference = references.length === 1 ? apiFields(references[0]) : undefined;
		const namespace = reference && this.matchesTenant(tenantId, reference.tenant) && this.#id(reference.name);
		return {
			caseId,
			objectName,
			tenantId,
			subject: this.redact(spec?.subject),
			status: supportLabel(this.redact(spec?.status), /^STATUS_/, undefined, statusAliases),
			priority:
				supportPriorities.find(entry => entry.value === spec?.priority)?.label ?? this.redact(spec?.priority),
			type: supportLabel(this.redact(spec?.type), /^(?:TYPE_|SUPPORT_TYPE_)/, Object.keys(supportTypes)),
			topic: supportLabel(
				this.redact(spec?.topic),
				/^(?:(?:ACCOUNT_SUPPORT|TECHNICAL_SUPPORT|INCIDENT_SUPPORT|TASK|PROBLEM|QUESTION)_)?TOPIC_/,
				Object.values(supportTypes).flat(),
				topicAliases,
			),
			workspace: supportLabel(
				this.redact(spec?.service),
				/^SS_/,
				supportWorkspaces.map(entry => entry.label),
				workspaceAliases,
			),
			namespace: namespace || undefined,
			namespaceUid: namespace ? this.#id(reference?.uid) : undefined,
			author: this.redact(
				spec?.author_name ?? spec?.created_by ?? row.creator_name ?? row.creator ?? systemMetadata?.creator_id,
			),
			createdAt: this.redact(spec?.created_at ?? row.creation_timestamp ?? systemMetadata?.creation_timestamp),
			updatedAt: this.redact(
				spec?.update_at ?? spec?.updated_at ?? row.modification_timestamp ?? systemMetadata?.modification_timestamp,
			),
		};
	}

	async #read(path: string, scope: string, signal?: AbortSignal): Promise<Fields> {
		this.assertCurrent(signal);
		const client = this.client();
		let response: Awaited<ReturnType<XCSHApiClient["readSupport"]>>;
		try {
			response = await client.readSupport(path, signal);
		} catch {
			this.assertCurrent(signal);
			throw new Error(`The ${scope} request failed in the active XC login profile.`);
		}
		this.assertCurrent(signal);
		const { status } = response;
		if (status === 401 || status === 403)
			throw new SupportAccessDeniedError(
				`Access to ${scope} was denied in the active XC login profile (HTTP ${status}).`,
			);
		if (status < 200 || status >= 300)
			throw new Error(`Could not read ${scope} in the active XC login profile (HTTP ${status}).`);
		const body = apiFields(response.body);
		if (response.invalidBody || !body) throw new Error(`XC returned an invalid response for ${scope}.`);
		return body;
	}

	async namespaceChoices(workspace: SupportWorkspace, signal?: AbortSignal): Promise<NamespaceChoices> {
		this.assertCurrent(signal);
		this.#assertApiUrl();
		const { rule, built_ins } = workspace.namespace;
		if (rule === "omitted") return { names: [], eligibility: "omitted" };
		try {
			const inventory = await this.client().readNamespaceInventory(signal);
			this.assertCurrent(signal);
			return {
				names: inventory.names.filter(
					name => (built_ins.includes(name) || (rule === "tenant" && !reserved.has(name))) && this.#id(name),
				),
				eligibility: "verified",
			};
		} catch {
			this.assertCurrent(signal);
			return { names: built_ins, eligibility: "unverified" };
		}
	}

	async #draft(query: SupportDraft, signal?: AbortSignal): Promise<SupportResult> {
		const workspace = supportWorkspaces.find(entry => entry.label === query.workspace);
		if (!workspace)
			throw new Error(`Choose Workspace from ${supportWorkspaces.map(entry => entry.label).join(", ")}.`);
		const topics = Object.hasOwn(supportTypes, query.type) ? supportTypes[query.type] : undefined;
		if (!topics) throw new Error(`Choose Type from ${Object.keys(supportTypes).join(", ")}.`);
		if (!topics.includes(query.topic)) throw new Error(`Choose Topic for ${query.type} from ${topics.join(", ")}.`);
		const priority = supportPriorities.find(
			entry => entry.value === query.priority || entry.label === query.priority,
		);
		if (!priority) throw new Error(`Choose Priority from ${supportPriorities.map(entry => entry.value).join(", ")}.`);
		if (query.timezone !== undefined && !supportTimezones.includes(query.timezone))
			throw new Error("Choose an exact Timezone label from the Console catalog, or leave Timezone empty.");
		const subject = this.redact(query.subject);
		const productData = this.redact(query.productData);
		if (!subject || !productData) throw new Error("Subject and Product Data are required.");
		const { namespace } = query;
		const rule = workspace.namespace.rule;
		if (rule === "omitted" && namespace !== undefined)
			throw new Error(`Namespace is omitted for ${workspace.label}.`);
		if (rule !== "omitted" && (!isNamespaceName(namespace) || !this.#id(namespace)))
			throw new Error(`Choose an exact Namespace for ${workspace.label}.`);
		if (
			namespace &&
			(rule === "fixed" || reserved.has(namespace)) &&
			!workspace.namespace.built_ins.includes(namespace)
		)
			throw new Error(`That Namespace is unavailable for ${workspace.label}.`);
		const choices = await this.namespaceChoices(workspace, signal);
		this.assertCurrent(signal);
		if (namespace && choices.eligibility === "verified" && !choices.names.includes(namespace))
			throw new Error(`Choose a Namespace available for ${workspace.label} in the active context.`);
		return {
			action: "draft",
			tenant: this.#tenant,
			namespaceEligibility: choices.eligibility,
			draft: {
				workspace: workspace.label,
				namespace,
				type: query.type,
				topic: query.topic,
				priority: priority.label,
				subject,
				productData,
				timeline: this.redact(query.timeline),
				ongoing: query.ongoing ?? false,
				timezone: query.timezone,
				additionalDetails: this.redact(query.additionalDetails),
			},
		};
	}

	execute(query: Extract<SupportQuery, { action: "get" }>, signal?: AbortSignal): Promise<SupportDetail>;
	execute(
		query: Extract<SupportQuery, { action: "comments" }>,
		signal?: AbortSignal,
		replyText?: SupportReplyText,
	): Promise<SupportCommentPage>;
	execute(query: Extract<SupportQuery, { action: "list" }>, signal?: AbortSignal): Promise<SupportList>;
	execute(query: SupportQuery, signal?: AbortSignal): Promise<SupportResult>;
	async execute(query: SupportQuery, signal?: AbortSignal, replyText?: SupportReplyText): Promise<SupportResult> {
		this.assertCurrent(signal);
		if (query.action === "draft") {
			this.#assertApiUrl();
			return this.#draft(query, signal);
		}
		const managedClient = this.snapshot.delegatedTenant ? `${basePath}/managed_client` : undefined;
		if (query.action === "list") {
			const scope = query.scope ?? "standard";
			const filter = query.filter ?? "all";
			const search = this.redact(query.search?.trim());
			const collectionBase = scope === "admin" ? (managedClient ?? `${basePath}/admin`) : basePath;
			const path = `${collectionBase}/customer_supports?report_fields=spec`;
			const body = await this.#read(
				path,
				scope === "admin" ? "tenant-wide support tickets" : "your support tickets",
				signal,
			);
			if (body.items !== undefined && !Array.isArray(body.items))
				throw new Error("XC returned an invalid support list.");
			const items: unknown[] = Array.isArray(body.items) ? body.items : [];
			const cases = items.flatMap(value => {
				const row = apiFields(value);
				const item = row && this.#case(row, apiFields(row.get_spec), body.tenant);
				if (!item) return [];
				const { tenantId: _, ...overview } = item;
				const spec = apiFields(row?.get_spec);
				supportSearchDetails.set(
					overview,
					[this.redact(spec?.description), this.redact(spec?.product_data)].filter(Boolean).join(" "),
				);
				return [overview];
			});
			return {
				action: "list",
				tenant: this.#tenant,
				scope,
				filter,
				...(search ? { search } : {}),
				cases: cases
					.sort((left, right) => compareSupportTime(right.createdAt, left.createdAt))
					.filter(item => supportMatchesFilter(item, filter) && supportMatchesSearch(item, search)),
				partial:
					supportHasErrors(body) ||
					hasContinuation(body) ||
					body.partial === true ||
					body.has_more === true ||
					cases.length !== items.length ||
					(typeof body.total_count === "number" && body.total_count !== cases.length),
			};
		}
		if (query.action === "get") {
			const path = `${managedClient ?? basePath}/customer_supports/${exactId(query.caseId, "provider case ID")}`;
			if (!this.#id(query.caseId)) throw new Error("Provide an exact provider case ID.");
			const body = await this.#read(path, "support case detail", signal);
			const spec = apiFields(body.spec);
			const detail = this.#case(body, spec);
			if (!detail || !spec || supportHasErrors(body) || (spec.tp_id != null && spec.tp_id !== query.caseId))
				throw new Error("XC could not confirm detail for the requested provider case ID and scope.");
			return {
				action: "get",
				tenant: this.#tenant,
				case: { ...detail, caseId: this.#id(query.caseId) },
				description: this.redact(spec.description),
				productData: this.redact(spec.product_data),
				timeline: this.redact(spec.timeline),
				ongoing: typeof spec.ongoing === "boolean" ? spec.ongoing : undefined,
				timezone: this.redact(spec.timezone),
			};
		}
		const until = query.createdUntilTimestamp ?? new Date().toISOString();
		if (!supportUtcTimestamp(until))
			throw new Error("Use a UTC RFC 3339 comment timestamp such as 2026-01-01T12:00:00Z.");
		const name = exactId(query.objectName, "XC object name");
		if (!this.#id(query.objectName)) throw new Error("Provide an exact XC object name.");
		const cursor = new URLSearchParams({ created_until_timestamp: until });
		const body = await this.#read(
			`${basePath}/customer_support/${name}/comments?${cursor}`,
			"support comments",
			signal,
		);
		if (body.comments !== undefined && !Array.isArray(body.comments))
			throw new Error("XC returned invalid support comments.");
		const items: unknown[] = Array.isArray(body.comments) ? body.comments : [];
		const comments = items.flatMap(value => {
			const item = apiFields(value);
			if (!item || !this.matchesTenant(query.tenantId, body.tenant, item.tenant)) return [];
			const comment: SupportComment = {
				id: this.#id(item.comment_id),
				author: this.redact(item.author_name),
				...(typeof item.author_email === "string" &&
					/@(?:f5|f5networks)\.com$/i.test(item.author_email) && { f5Author: true }),
				createdAt: this.redact(item.created_at),
				text: this.redact(item.plain_text),
				attachments: Array.isArray(item.attachments_info)
					? item.attachments_info.length
					: Array.isArray(item.attachment_ids)
						? item.attachment_ids.length
						: 0,
			};
			if (replyText && typeof item.plain_text === "string")
				replyText.set(comment, stripApiTerminalControls(item.plain_text.replace(/\r\n?/g, "\n")));
			return [comment];
		});
		if (!this.matchesTenant(query.tenantId, body.tenant, apiFields(body.metadata)?.tenant))
			throw new Error("XC returned comments for a different tenant.");
		comments.sort((left, right) => compareSupportTime(right.createdAt, left.createdAt));
		const partial = body.all_comments_returned !== true || supportHasErrors(body) || comments.length !== items.length;
		const oldest = partial
			? comments
					.map(comment => comment.createdAt)
					.filter(supportUtcTimestamp)
					.sort(compareSupportTime)[0]
			: undefined;
		return {
			action: "comments",
			tenant: this.#tenant,
			objectName: query.objectName,
			until,
			comments,
			partial,
			oldest,
		};
	}
}

export interface SupportThread {
	comments: SupportComment[];
	coverage: "loading" | "complete" | "partial" | "unavailable";
	next?: string;
	problem?: string;
}

export async function readSupportThread(
	service: SupportService,
	item: SupportCase,
	signal: AbortSignal,
	prior?: SupportThread,
	replyText?: SupportReplyText,
): Promise<SupportThread> {
	if (prior && !prior.next) return prior;
	if (!item.objectName) return { comments: [], coverage: "unavailable", problem: "XC object name is unavailable." };
	const seen = new Map(
		(prior?.comments ?? []).map(comment => [supportCommentKey(comment, replyText?.get(comment)), comment]),
	);
	const finish = (coverage: SupportThread["coverage"], next?: string, problem?: string): SupportThread => ({
		comments: [...seen.values()].sort((a, b) => compareSupportTime(b.createdAt, a.createdAt)),
		coverage,
		next,
		problem,
	});
	let cutoff = prior?.next ?? new Date().toISOString();
	for (let page = 0; page < 3; page++) {
		const result = await service
			.execute(
				{ action: "comments", objectName: item.objectName, createdUntilTimestamp: cutoff, tenantId: item.tenantId },
				signal,
				replyText,
			)
			.catch((error: unknown) => {
				service.assertCurrent(signal);
				return error instanceof SupportAccessDeniedError ? error : undefined;
			});
		if (!result || result instanceof SupportAccessDeniedError)
			return finish(
				seen.size ? "partial" : "unavailable",
				cutoff,
				result?.message ?? "Comments request failed. Retry comments.",
			);
		let rejected = 0;
		for (const comment of result.comments) {
			if (supportUtcTimestamp(comment.createdAt) && compareSupportTime(comment.createdAt, cutoff) > 0) rejected++;
			else seen.set(supportCommentKey(comment, replyText?.get(comment)), comment);
		}
		if (result.comments.length > 0 && rejected === result.comments.length)
			return finish("partial", undefined, "XC returned comments outside the requested cutoff.");
		if (!result.partial)
			return rejected
				? finish("partial", undefined, "Some comments were outside the requested cutoff.")
				: finish("complete");
		if (!result.oldest || compareSupportTime(result.oldest, cutoff) >= 0)
			return finish("partial", undefined, "The comment cursor stopped advancing.");
		cutoff = result.oldest;
	}
	return finish("partial", cutoff, "Older comments are available to load.");
}

export function supportCommentKey(comment: SupportComment, text = comment.text): string {
	return comment.id ?? JSON.stringify([comment.createdAt, comment.author, text, comment.attachments]);
}

/** Abort an in-flight provider or XC read when its session or admitted context moves. */
export function watchSupportScope(service: SupportService, isCurrent: () => boolean, parent?: AbortSignal) {
	const owner = new AbortController();
	const signal = parent ? AbortSignal.any([parent, owner.signal]) : owner.signal;
	const check = () => {
		if (signal.aborted) return;
		try {
			if (!isCurrent()) throw new Error("Support session changed.");
			service.assertCurrent();
		} catch {
			owner.abort();
		}
	};
	check();
	const timer = setInterval(check, 150);
	return {
		signal,
		check() {
			check();
			signal.throwIfAborted();
		},
		dispose() {
			clearInterval(timer);
			owner.abort();
		},
	};
}
