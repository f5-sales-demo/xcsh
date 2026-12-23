import { SECRET_ENV_PATTERNS } from "@f5-sales-demo/pi-utils";
import supportForm from "../internal-urls/console-support-form.generated.json";
import { apiFields, hasContinuation, safeApiText } from "../tools/xcsh-api-presentation";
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

export type SupportQuery =
	| { action: "list"; scope?: SupportScope }
	| { action: "get"; caseId: string }
	| { action: "comments"; objectName: string; createdUntilTimestamp?: string }
	| ({ action: "draft" } & SupportDraft);

interface SupportCase {
	caseId?: string;
	objectName?: string;
	subject?: string;
	status?: string;
	priority?: string;
	type?: string;
	workspace?: string;
	namespace?: string;
	createdAt?: string;
	updatedAt?: string;
}

interface SupportComment {
	id?: string;
	author?: string;
	createdAt?: string;
	text?: string;
	attachments: number;
}

type NamespaceEligibility = "omitted" | "verified" | "unverified";
interface NamespaceChoices {
	names: readonly string[];
	eligibility: NamespaceEligibility;
}

export type SupportResult =
	| { action: "list"; tenant: string; scope: SupportScope; cases: SupportCase[]; partial: boolean }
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

const basePath = "/api/web/namespaces/system";
const segment = /^[\w.-]{1,256}$/;
const reserved = new Set(["system", "shared", "default"]);
type Settings = Parameters<typeof isUnchangedConsoleExecution>[0];
type Fields = NonNullable<ReturnType<typeof apiFields>>;

function exactId(id: string, label: string): string {
	if (!segment.test(id) || id === "." || id === "..") throw new Error(`Provide an exact ${label}.`);
	return encodeURIComponent(id);
}

function utcTimestamp(value: unknown): value is string {
	if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/.test(value)) return false;
	const time = new Date(value);
	return !Number.isNaN(time.valueOf()) && time.toISOString().slice(0, 19) === value.slice(0, 19);
}

function hasErrors(body: Fields) {
	return body.errors !== undefined && (!Array.isArray(body.errors) || body.errors.length > 0);
}

export class SupportService {
	readonly #apiUrl: string;
	readonly #token?: string;
	readonly #secrets: string[];
	readonly #tenant: string;

	constructor(
		private readonly settings: Settings,
		private readonly snapshot: ContextExecutionSnapshot,
		private readonly fetch?: FetchFn,
	) {
		const env = snapshot.environment;
		const base = env[XCSH_API_URL]?.replace(/\/+$/, "") ?? "";
		const url = URL.canParse(base) ? new URL(base) : undefined;
		if (url?.protocol !== "https:" || url.username || url.password || url.search || url.hash)
			throw new Error("Select a configured F5 Distributed Cloud context to use Support.");
		this.#apiUrl = base;
		this.#token = env[XCSH_API_TOKEN];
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

	assertCurrent(signal?: AbortSignal) {
		signal?.throwIfAborted();
		if (!isUnchangedConsoleExecution(this.settings, this.snapshot))
			throw new Error("The XC context changed. Open Support again in the active context.");
	}

	#client() {
		if (!this.#token) throw new Error("The active XC context has no API credential for Support reads.");
		return new XCSHApiClient({
			apiUrl: this.#apiUrl,
			apiToken: this.#token,
			delegatedTenant: this.snapshot.delegatedTenant,
			fetch: this.fetch,
		});
	}

	#text(value: unknown): string | undefined {
		if (typeof value !== "string") return;
		let text = value;
		for (const secret of this.#secrets) text = text.replaceAll(secret, "[Redacted]");
		return safeApiText(text) || undefined;
	}

	#id(value: unknown): string | undefined {
		if (typeof value !== "string" || !segment.test(value) || value === "." || value === "..") return;
		return this.#text(value) === value ? value : undefined;
	}

	#matchesTenant(...values: unknown[]): boolean {
		const delegated = this.snapshot.delegatedTenant;
		return !delegated || values.every(value => value == null || value === "" || value === delegated.tenantId);
	}

	#case(row: Fields, spec: Fields | undefined): SupportCase | undefined {
		const metadata = apiFields(row.metadata);
		if (!this.#matchesTenant(row.tenant, metadata?.tenant, apiFields(row.system_metadata)?.tenant)) return;
		const objectName = this.#id(row.name ?? metadata?.name);
		const caseId = this.#id(spec?.tp_id);
		if (!objectName && !caseId) return;
		const namespace = apiFields(Array.isArray(spec?.namespace) ? spec.namespace[0] : undefined);
		return {
			caseId,
			objectName,
			subject: this.#text(spec?.subject),
			status: this.#text(spec?.status),
			priority: this.#text(spec?.priority),
			type: this.#text(spec?.type),
			workspace: this.#text(spec?.service),
			namespace: this.#text(namespace?.name ?? row.namespace ?? metadata?.namespace),
			createdAt: this.#text(spec?.created_at),
			updatedAt: this.#text(spec?.update_at),
		};
	}

	async #read(path: string, scope: string, signal?: AbortSignal): Promise<Fields> {
		this.assertCurrent(signal);
		const client = this.#client();
		let response: Awaited<ReturnType<XCSHApiClient["readSupport"]>>;
		try {
			response = await client.readSupport(path, signal);
		} catch {
			this.assertCurrent(signal);
			throw new Error(`The ${scope} request failed in the active XC context.`);
		}
		this.assertCurrent(signal);
		const { status } = response;
		if (status === 401 || status === 403)
			throw new Error(`Access to ${scope} was denied in the active XC context (HTTP ${status}).`);
		if (status < 200 || status >= 300)
			throw new Error(`Could not read ${scope} in the active XC context (HTTP ${status}).`);
		const body = apiFields(response.body);
		if (response.invalidBody || !body) throw new Error(`XC returned an invalid response for ${scope}.`);
		return body;
	}

	async namespaceChoices(workspace: SupportWorkspace, signal?: AbortSignal): Promise<NamespaceChoices> {
		this.assertCurrent(signal);
		const { rule, built_ins } = workspace.namespace;
		if (rule === "omitted") return { names: [], eligibility: "omitted" };
		try {
			const inventory = await this.#client().readNamespaceInventory(signal);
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
		const subject = this.#text(query.subject);
		const productData = this.#text(query.productData);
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
				timeline: this.#text(query.timeline),
				ongoing: query.ongoing ?? false,
				timezone: query.timezone,
				additionalDetails: this.#text(query.additionalDetails),
			},
		};
	}

	async execute(query: SupportQuery, signal?: AbortSignal): Promise<SupportResult> {
		this.assertCurrent(signal);
		if (query.action === "draft") return this.#draft(query, signal);
		if (query.action === "list") {
			const scope = query.scope ?? "standard";
			const path = `${basePath}${scope === "admin" ? "/admin" : ""}/customer_supports?report_fields=spec`;
			const body = await this.#read(path, `${scope} support requests`, signal);
			if (body.items !== undefined && !Array.isArray(body.items))
				throw new Error("XC returned an invalid support list.");
			const items: unknown[] = Array.isArray(body.items) ? body.items : [];
			const cases = items.flatMap(value => {
				const row = apiFields(value);
				const item = row && this.#case(row, apiFields(row.get_spec));
				return item ? [item] : [];
			});
			return {
				action: "list",
				tenant: this.#tenant,
				scope,
				cases,
				partial:
					hasErrors(body) ||
					hasContinuation(body) ||
					body.partial === true ||
					body.has_more === true ||
					cases.length !== items.length ||
					(typeof body.total_count === "number" && body.total_count !== cases.length),
			};
		}
		if (query.action === "get") {
			const path = `${basePath}/customer_supports/${exactId(query.caseId, "provider case ID")}`;
			if (!this.#id(query.caseId)) throw new Error("Provide an exact provider case ID.");
			const body = await this.#read(path, "support case detail", signal);
			const spec = apiFields(body.spec);
			const detail = this.#case(body, spec);
			if (!detail || !spec || hasErrors(body) || (spec.tp_id != null && spec.tp_id !== query.caseId))
				throw new Error("XC could not confirm detail for the requested provider case ID and scope.");
			return {
				action: "get",
				tenant: this.#tenant,
				case: { ...detail, caseId: this.#id(query.caseId) },
				description: this.#text(spec.description),
				productData: this.#text(spec.product_data),
				timeline: this.#text(spec.timeline),
				ongoing: typeof spec.ongoing === "boolean" ? spec.ongoing : undefined,
				timezone: this.#text(spec.timezone),
			};
		}
		const until = query.createdUntilTimestamp ?? new Date().toISOString();
		if (!utcTimestamp(until)) throw new Error("Use a UTC RFC 3339 comment timestamp such as 2026-01-01T12:00:00Z.");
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
			return item
				? [
						{
							id: this.#id(item.comment_id),
							author: this.#text(item.author_name),
							createdAt: this.#text(item.created_at),
							text: this.#text(item.plain_text),
							attachments: Array.isArray(item.attachments_info)
								? item.attachments_info.length
								: Array.isArray(item.attachment_ids)
									? item.attachment_ids.length
									: 0,
						},
					]
				: [];
		});
		const partial = body.all_comments_returned !== true || hasErrors(body) || comments.length !== items.length;
		const oldest = partial
			? comments
					.map(comment => comment.createdAt)
					.filter(utcTimestamp)
					.sort((a, b) => Date.parse(a) - Date.parse(b))[0]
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
