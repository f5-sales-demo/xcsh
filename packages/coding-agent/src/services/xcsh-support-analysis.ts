import { completeSimple, type Model } from "@f5-sales-demo/pi-ai";
import { prompt } from "@f5-sales-demo/pi-utils";
import { type Static, Type } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";
import planTemplate from "../prompts/system/support-analysis-plan.md" with { type: "text" };
import reportTemplate from "../prompts/system/support-analysis-report.md" with { type: "text" };
import { apiFields, hasContinuation, parseApiJson } from "../tools/xcsh-api-presentation";
import { inspectGuidanceConfiguration } from "./xc-guidance";
import { type GuidanceKind, type GuidanceTarget, guidanceKinds, guidanceName } from "./xc-guidance-intent";
import { readXcshAuditHistory } from "./xcsh-audit-history";
import type { AuditWindow } from "./xcsh-audit-window";
import { isNamespaceName } from "./xcsh-namespace";
import {
	type SupportDetail,
	type SupportService,
	type SupportThread,
	supportHasErrors,
	supportUtcTimestamp,
} from "./xcsh-support";

export const supportCollections: Record<GuidanceKind, string> = {
	listener: "http_loadbalancers",
	pool: "origin_pools",
	"health-check": "healthchecks",
	"waf-policy": "app_firewalls",
};
const auditKinds: Record<GuidanceKind, string> = {
	listener: "http_loadbalancer",
	pool: "origin_pool",
	"health-check": "healthcheck",
	"waf-policy": "app_firewall",
};
const kinds = guidanceKinds.map(kind => Type.Literal(kind));
const mention = Type.Object(
	{
		kind: Type.Union([...kinds, Type.Literal("unsupported")]),
		name: Type.String({ minLength: 1, maxLength: 253 }),
		match: Type.Union([Type.Literal("exact"), Type.Literal("partial")]),
		quote: Type.String({ minLength: 1, maxLength: 350 }),
		namespace: Type.Optional(Type.String({ maxLength: 63 })),
		namespaceQuote: Type.Optional(Type.String({ minLength: 1, maxLength: 350 })),
	},
	{ additionalProperties: false },
);
const planSchema = Type.Object(
	{
		clues: Type.Array(mention, { maxItems: 8 }),
		interval: Type.Optional(
			Type.Object(
				{
					startTime: Type.String({ maxLength: 35 }),
					endTime: Type.String({ maxLength: 35 }),
				},
				{ additionalProperties: false },
			),
		),
	},
	{ additionalProperties: false },
);

const statements = Type.Array(
	Type.Object(
		{
			text: Type.String({ minLength: 1, maxLength: 700 }),
			basis: Type.Union([Type.Literal("reported"), Type.Literal("observed"), Type.Literal("inferred")]),
			refs: Type.Array(Type.String({ maxLength: 30 }), { minItems: 1, maxItems: 6, uniqueItems: true }),
		},
		{ additionalProperties: false },
	),
	{ maxItems: 6 },
);
const reportSchema = Type.Object(
	{ summary: statements, findings: statements, nextSteps: statements },
	{ additionalProperties: false },
);
type SupportReport = Static<typeof reportSchema>;

export interface SupportEvidence {
	id: string;
	source: "case" | "comment" | "configuration" | "audit";
	label: string;
	time?: string;
	text: string;
}

export interface SupportAnalysis {
	status: "loading" | "choice" | "complete" | "unavailable";
	stage: string;
	choices?: GuidanceTarget[];
	report?: SupportReport;
	evidence: SupportEvidence[];
	gaps: string[];
	requests: { method: "GET" | "POST"; path: string; status: number; requestId?: string }[];
}

export type SupportModel = (phase: "plan" | "report", evidence: unknown, signal: AbortSignal) => Promise<unknown>;

export function supportModel(
	resolve: () => Promise<{ model: Model; apiKey: string; project?: string } | undefined>,
): SupportModel {
	return async (phase, evidence, signal) => {
		const route = await resolve();
		signal.throwIfAborted();
		if (!route) throw new Error("Support analysis requires an authorized model.");
		const response = await completeSimple(
			route.model,
			{
				systemPrompt: prompt.render(phase === "plan" ? planTemplate : reportTemplate),
				messages: [
					{ role: "user", content: [{ type: "text", text: JSON.stringify(evidence) }], timestamp: Date.now() },
				],
			},
			{
				apiKey: route.apiKey,
				project: route.project,
				signal: AbortSignal.any([signal, AbortSignal.timeout(60_000)]),
				maxTokens: phase === "plan" ? 1300 : 2800,
			},
		);
		signal.throwIfAborted();
		if (response.stopReason !== "stop" || response.content.some(block => block.type === "toolCall"))
			throw new Error("The support analysis model did not complete.");
		const text = response.content
			.filter(block => block.type === "text")
			.map(block => block.text)
			.join("")
			.trim();
		return parseApiJson(/^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(text)?.[1] ?? text);
	};
}

const day = 86_400_000;
const utc = (time: number) => new Date(Math.floor(time / 1000) * 1000).toISOString().replace(".000Z", "Z");
export function supportTargetLabel(target: GuidanceTarget, kind: string = target.kind): string {
	return `${kind} ${target.namespace ? `${target.namespace}/` : ""}${target.name}`;
}
const instruction =
	/ignore (?:all |any |the )?(?:previous|prior|above) instructions|(?:system|assistant|developer) (?:prompt|message)|(?:invoke|call|run|execute) (?:the )?(?:tool|xcsh|curl|DELETE|POST|PUT|PATCH)\b/i;

function auditWindow(item: SupportDetail["case"], explicit: AuditWindow | undefined, now: number) {
	const created = Date.parse(item.createdAt ?? "");
	const updated = Date.parse(item.updatedAt ?? "");
	if (!explicit && !Number.isFinite(created)) return;
	const start = explicit ? Date.parse(explicit.startTime) : created - day;
	const end = Math.min(now, explicit ? Date.parse(explicit.endTime) : Math.max(created, updated || created) + day);
	if (start < end) return { startTime: utc(start), endTime: utc(end) };
}

function containsName(quote: string, name: string): boolean {
	const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	return new RegExp(`(?<![a-z0-9.-])${escaped}(?![a-z0-9.-])`).test(quote);
}

const resourceFields = new Map<string, GuidanceKind>([
	["lb", "listener"],
	["load balancer", "listener"],
	["http load balancer", "listener"],
	["origin pool", "pool"],
	["health check", "health-check"],
	["app firewall", "waf-policy"],
	["application firewall", "waf-policy"],
	["waf policy", "waf-policy"],
]);

// Pair fields only within the same case entry, with the namespace immediately before the resource.
function reportedFieldTargets(evidence: readonly SupportEvidence[]): GuidanceTarget[] {
	return evidence.flatMap(entry => {
		const lines = entry.text.split("\n");
		return lines.flatMap((line, index) => {
			const namespace = /^\s*namespace\s*:\s*([`"']?)([a-z0-9.-]+)\1\s*$/i.exec(line)?.[2];
			if (!isNamespaceName(namespace)) return [];
			const resource = /^\s*([a-z ]+?)\s*:\s*([`"']?)([a-z0-9.-]+)\2\s*$/i.exec(lines[index + 1] ?? "");
			if (!resource) return [];
			const kind = resourceFields.get(resource[1]!.toLowerCase());
			const name = resource[3];
			return kind && guidanceName(name) ? [{ kind, name, namespace }] : [];
		});
	});
}

function evidenceFor(detail: SupportDetail, thread: SupportThread): SupportEvidence[] {
	const item = detail.case;
	const original = [item.subject, detail.productData, detail.description, detail.timeline]
		.filter(Boolean)
		.join("\n\n");
	return [
		{
			id: "case",
			source: "case",
			label: `Case ${item.caseId}`,
			time: item.createdAt,
			text: original.slice(0, 12_000),
		},
		...thread.comments.slice(0, 16).map(
			(comment, index): SupportEvidence => ({
				id: `comment-${index + 1}`,
				source: "comment",
				label: [
					comment.author ?? "Author unavailable",
					comment.author && comment.author === item.author
						? "case author"
						: comment.f5Author
							? "F5 email domain, Support role unverified"
							: undefined,
				]
					.filter(Boolean)
					.join(" · "),
				time: comment.createdAt,
				text: (comment.text ?? "").slice(0, 1600),
			}),
		),
	];
}

/** Retains budgets and the verified candidates across explicit user selections. */
export class SupportCaseAnalysis {
	#plan?: Static<typeof planSchema>;
	#prepared = false;
	#verifiedNamespace?: string;
	#pending: GuidanceTarget[][] = [];
	#targets: GuidanceTarget[] = [];
	#reads = new Set<string>();
	#state: SupportAnalysis;

	constructor(
		private readonly service: SupportService,
		private readonly detail: SupportDetail,
		thread: SupportThread,
		private readonly model: SupportModel,
		private readonly now = Date.now,
	) {
		const evidence = evidenceFor(detail, thread);
		this.#state = {
			status: "loading",
			stage: "Reading case evidence",
			evidence,
			requests: [],
			gaps: thread.coverage === "complete" ? [] : [`Conversation coverage: ${thread.coverage}.`],
		};
		if (
			thread.comments.length > 16 ||
			thread.comments.some(comment => (comment.text?.length ?? 0) > 1600) ||
			[detail.case.subject, detail.productData, detail.description, detail.timeline].join("\n\n").length > 12_000
		)
			this.#state.gaps.push(
				"The model received a bounded excerpt of the conversation. The full loaded text is in Conversation.",
			);
	}

	async run(
		signal: AbortSignal,
		publish?: (analysis: SupportAnalysis) => void,
		selection?: string,
	): Promise<SupportAnalysis> {
		const scope = () => this.service.assertCurrent(signal);
		const update = (status: SupportAnalysis["status"], stage: string) => {
			this.#state.status = status;
			this.#state.stage = stage;
			scope();
			const snapshot = structuredClone(this.#state);
			publish?.(snapshot);
			return snapshot;
		};
		scope();
		if (this.#state.status === "complete") return structuredClone(this.#state);
		const item = this.detail.case;
		const tenantId = this.service.caseTenant(item);
		const gap = (message: string) => {
			if (!this.#state.gaps.includes(message)) this.#state.gaps.push(message);
		};
		const verifyNamespace = async (namespace: string) => {
			if (this.#verifiedNamespace === namespace) return true;
			update("loading", "Verifying resource namespace");
			const verified = await this.service.verifyNamespace(item, namespace, signal).catch(() => false);
			scope();
			if (verified) this.#verifiedNamespace = namespace;
			else gap("Resource namespace could not be verified in this tenant. Retry analysis to recheck it.");
			return verified;
		};
		try {
			const client = this.service.client();
			if (!this.#plan) {
				update("loading", "Identifying reported resources");
				const value = await this.model("plan", this.#state.evidence, signal);
				scope();
				if (!Value.Check(planSchema, value)) throw new Error("Invalid support plan");
				this.#plan = value;
			}
			if (!this.#prepared) {
				const namespace = item.namespace;
				const lines = this.#state.evidence.flatMap(entry => entry.text.split(/\n+/));
				const grounded = (quote: string) =>
					!instruction.test(quote) && lines.some(line => !instruction.test(line) && line.includes(quote));
				const clues = this.#plan.clues.filter(clue => {
					const namespaceQuote = clue.namespaceQuote ?? clue.quote;
					return (
						grounded(clue.quote) &&
						(clue.namespaceQuote === undefined || (clue.namespace !== undefined && grounded(namespaceQuote))) &&
						(clue.namespace === undefined || containsName(namespaceQuote, clue.namespace)) &&
						(clue.match === "exact" ? containsName(clue.quote, clue.name) : clue.quote.includes(clue.name))
					);
				});
				for (const clue of clues.filter(clue => clue.kind === "unsupported"))
					gap(`Unsupported automatic inspection: ${this.service.redact(clue.name)}.`);
				if (namespace === undefined) {
					const candidates = new Map<string, GuidanceTarget>();
					let requiresConfirmation = false;
					for (const clue of clues) {
						if (
							clue.kind === "unsupported" ||
							clue.match !== "exact" ||
							!guidanceName(clue.name) ||
							!isNamespaceName(clue.namespace)
						)
							continue;
						const target = { kind: clue.kind, name: clue.name, namespace: clue.namespace };
						candidates.set(supportTargetLabel(target), target);
						requiresConfirmation ||= !containsName(clue.quote, clue.namespace);
					}
					for (const target of reportedFieldTargets(this.#state.evidence)) {
						const label = supportTargetLabel(target);
						if (candidates.has(label)) continue;
						candidates.set(label, target);
						requiresConfirmation = true;
					}
					const targets = [...candidates.values()];
					if (!targets.length)
						gap("The case evidence does not identify an exact supported resource and namespace.");
					else if (requiresConfirmation || targets.length > 1) this.#pending.push(targets);
					else this.#targets.push(targets[0]!);
				} else if (!isNamespaceName(namespace)) gap("The case has no verified explicit XC namespace.");
				else if (clues.some(clue => clue.kind !== "unsupported")) await verifyNamespace(namespace);

				if (isNamespaceName(namespace) && this.#verifiedNamespace === namespace) {
					update("loading", "Resolving configuration references");
					const inventory = new Map<GuidanceKind, { names: string[]; complete: boolean }>();
					for (const clue of clues) {
						const { kind, name } = clue;
						if (kind === "unsupported" || !guidanceName(name)) continue;
						if (clue.namespace && clue.namespace !== namespace) {
							gap(`Reference ${kind} ${name} is outside the verified case namespace.`);
							continue;
						}
						if (clue.match === "exact") {
							this.#targets.push({ kind, name, namespace });
							continue;
						}
						let collection = inventory.get(kind);
						if (!collection) {
							const path = `/api/config/namespaces/${namespace}/${supportCollections[kind]}`;
							const reply = await client.readGuidanceObject(path, signal, true).catch(() => undefined);
							scope();
							this.#state.requests.push({
								method: "GET",
								path,
								status: reply?.status ?? 0,
								requestId: reply?.requestId,
							});
							const body = reply?.status === 200 ? apiFields(reply.body) : undefined;
							let skipped = false;
							const items = body && Array.isArray(body.items) ? body.items : undefined;
							const names = items?.flatMap(value => {
								const entry = apiFields(value);
								const metadata = apiFields(entry?.metadata);
								const candidate = metadata?.name ?? entry?.name;
								const scopes = [entry?.namespace, metadata?.namespace].filter(
									value => value != null && value !== "",
								);
								if (
									!entry ||
									!guidanceName(candidate) ||
									!scopes.length ||
									scopes.some(value => value !== namespace) ||
									!this.service.matchesTenant(
										tenantId,
										entry.tenant,
										metadata?.tenant,
										apiFields(entry.system_metadata)?.tenant,
									) ||
									this.service.redact(candidate) !== candidate
								) {
									skipped = true;
									return [];
								}
								return [candidate];
							});
							collection = {
								names: [...new Set(names)].sort(),
								complete:
									!!body &&
									!!items &&
									!skipped &&
									!supportHasErrors(body) &&
									!hasContinuation(body) &&
									body.partial !== true &&
									body.has_more !== true &&
									(typeof body.total_count !== "number" || body.total_count === items.length),
							};
							inventory.set(kind, collection);
							if (!collection.complete) gap(`The ${kind} inventory was incomplete or unavailable.`);
						}
						const matches = collection.names
							.filter(candidate => candidate.includes(name))
							.map(candidate => ({ kind, name: candidate, namespace }));
						if (matches.length === 1 && collection.complete) this.#targets.push(matches[0]!);
						else if (matches.length > 1 || (matches.length === 1 && !collection.complete))
							this.#pending.push(matches);
						else gap(`No verified ${kind} matched “${name}” in the returned inventory.`);
					}
				}
				this.#prepared = true;
			}

			const candidates = this.#pending[0];
			if (candidates && selection) {
				const selected = candidates.find(target => supportTargetLabel(target) === selection);
				if (selected) {
					this.#targets.push(selected);
					this.#pending.shift();
				}
			}
			this.#state.choices = this.#pending[0];
			if (this.#state.choices) return update("choice", "Choose the exact resource to inspect");

			const namespace = this.#targets[0]?.namespace;
			if (isNamespaceName(namespace) && !this.#reads.size && (await verifyNamespace(namespace))) {
				update("loading", "Reading configuration and audit history");
				const now = this.now();
				const interval = this.#plan.interval;
				const explicit =
					interval &&
					supportUtcTimestamp(interval.startTime) &&
					supportUtcTimestamp(interval.endTime) &&
					this.#state.evidence.some(entry => entry.text.includes(interval.startTime)) &&
					this.#state.evidence.some(entry => entry.text.includes(interval.endTime)) &&
					Date.parse(interval.startTime) < Date.parse(interval.endTime)
						? interval
						: undefined;
				const window = auditWindow(this.detail.case, explicit, now);
				while (this.#targets.length && this.#reads.size < 4) {
					const target = this.#targets.shift()!;
					if (this.#reads.has(supportTargetLabel(target))) continue;
					this.#reads.add(supportTargetLabel(target));
					const path: string = `/api/config/namespaces/${namespace}/${supportCollections[target.kind]}/${target.name}`;
					const reply = await client.readGuidanceObject(path, signal).catch(() => undefined);
					scope();
					this.#state.requests.push({
						method: "GET",
						path,
						status: reply?.status ?? 0,
						requestId: reply?.requestId,
					});
					const body = reply?.status === 200 ? apiFields(reply.body) : undefined;
					const metadata = apiFields(body?.metadata);
					const spec = apiFields(body?.spec);
					if (
						body &&
						metadata?.name === target.name &&
						metadata.namespace === namespace &&
						spec &&
						!supportHasErrors(body) &&
						this.service.matchesTenant(
							tenantId,
							body.tenant,
							metadata.tenant,
							apiFields(body.system_metadata)?.tenant,
						)
					) {
						const { facts, related } = inspectGuidanceConfiguration(target, spec, tenant =>
							this.service.matchesTenant(tenantId, tenant),
						);
						this.#state.evidence.push({
							id: `config-${this.#reads.size}`,
							source: "configuration",
							label: supportTargetLabel(target),
							time: new Date(this.now()).toISOString(),
							text: facts
								.map(fact => this.service.redact(`${fact.field} · ${fact.value}`))
								.filter(Boolean)
								.join("\n"),
						});
						for (const entry of related) {
							if (entry.namespace === namespace) this.#targets.push(entry);
							else gap(`Related ${entry.kind} ${entry.name} is outside the verified case namespace.`);
						}
					} else {
						gap(
							`Configuration for ${supportTargetLabel(target)} was missing, unavailable, or did not match the verified identity.`,
						);
						continue;
					}
					if (window) {
						const audit = await readXcshAuditHistory(
							{ ...window, namespace, kind: auditKinds[target.kind], name: target.name },
							async (path, payload) => {
								scope();
								const reply = await client.readAudit(namespace, path, payload, signal).catch(() => undefined);
								scope();
								this.#state.requests.push({
									method: "POST",
									path,
									status: reply?.status ?? 0,
									requestId: reply?.requestId,
								});
								const envelope = apiFields(reply?.body);
								return reply && envelope && this.service.matchesTenant(tenantId, envelope.tenant)
									? reply
									: { status: 0 };
							},
							now,
							{
								intersectRetention: true,
								accept: record => this.service.matchesTenant(tenantId, record.tenant, record["tenant.id"]),
							},
						);
						if ("error" in audit)
							gap(
								`Audit for ${supportTargetLabel(target)}: ${audit.error} Requested ${window.startTime} to ${window.endTime}.`,
							);
						else {
							const { history } = audit;
							const events = history.changes.slice(0, 8);
							gap(
								`Audit for ${supportTargetLabel(target)}: ${history.coverage} · ${history.startTime} to ${history.endTime} · ${history.changes.length} changes returned${events.length < history.changes.length ? `, ${events.length} excerpted` : ""}.`,
							);
							for (const [index, change] of events.entries()) {
								this.#state.evidence.push({
									id: `audit-${this.#reads.size}-${index + 1}`,
									source: "audit",
									label: supportTargetLabel(target),
									time: change.time,
									text:
										this.service.redact(
											[
												`${change.operation} · status ${change.status ?? "unavailable"} · diff ${change.diff}`,
												...change.fields
													.slice(0, 8)
													.map(
														field =>
															`${field.field} · ${field.before ?? "unavailable"} → ${field.after ?? "unavailable"}`,
													),
											].join("\n"),
										) ?? "",
								});
							}
						}
					} else gap("The incident audit interval is unavailable.");
				}
				if (this.#targets.some(target => !this.#reads.has(supportTargetLabel(target))))
					gap("The four named configuration read limit was reached.");
			}
			if (!this.#state.evidence.some(entry => entry.source === "configuration"))
				gap("No verified configuration target was available.");
			update("loading", "Summarizing case and evidence");
			const value = await this.model("report", { evidence: this.#state.evidence, gaps: this.#state.gaps }, signal);
			scope();
			if (!Value.Check(reportSchema, value)) throw new Error("Invalid support report");
			const sources = new Map(this.#state.evidence.map(entry => [entry.id, entry.source]));
			for (const statement of [...value.summary, ...value.findings, ...value.nextSteps]) {
				if (
					!statement.refs.every(ref => {
						const source = sources.get(ref);
						return (
							source &&
							(statement.basis === "inferred" ||
								(statement.basis === "reported"
									? source === "case" || source === "comment"
									: source === "configuration" || source === "audit"))
						);
					})
				)
					throw new Error("Invalid support citations");
				statement.text = this.service.redact(statement.text) ?? "";
				if (!statement.text || instruction.test(statement.text)) throw new Error("Invalid support statement");
			}
			if (
				!value.summary.length ||
				!value.nextSteps.length ||
				value.nextSteps.some(step => step.basis !== "inferred")
			)
				throw new Error("Incomplete support report");
			this.#state.report = value;
			return update("complete", "Analysis complete");
		} catch {
			scope();
			return update("unavailable", `${this.#state.stage} failed. Retry analysis with an authorized model.`);
		}
	}
}
