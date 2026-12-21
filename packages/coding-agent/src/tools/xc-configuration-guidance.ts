import { createHash } from "node:crypto";
import type { AgentTool, AgentToolResult, PluginPresentation } from "@f5-sales-demo/pi-agent-core";
import { type Static, Type } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";
import {
	type ContextExecutionSnapshot,
	captureXcshToolExecution,
	contextExecutionScope,
} from "../services/context-execution";
import {
	buildGuidance,
	type GuidanceRead,
	type GuidanceReport,
	guidanceText,
	object,
	relatedGuidanceTargets,
} from "../services/xc-guidance";
import {
	acceptsGuidanceTarget,
	type GuidanceTarget,
	guidanceFamilies,
	guidanceGoals,
	guidanceIntent,
	guidanceKinds,
	guidanceName,
	guidancePath,
} from "../services/xc-guidance-intent";
import { XCSHApiClient } from "../services/xcsh-api-client";
import { formatXcshRequestScope, xcshRequestScope } from "../services/xcsh-request-scope";
import type { SessionEntry } from "../session/session-manager";
import type { ToolSession } from "./index";

export const XC_GUIDANCE_NAME = "xc_configuration_guidance";

const schema = Type.Object(
	{
		family: Type.Union(guidanceFamilies.map(value => Type.Literal(value))),
		goal: Type.Union([...new Set(Object.values(guidanceGoals).flat())].map(value => Type.Literal(value))),
		target: Type.Optional(
			Type.Object(
				{
					kind: Type.Union(guidanceKinds.map(value => Type.Literal(value))),
					name: Type.String({ maxLength: 253 }),
					namespace: Type.Optional(Type.String({ maxLength: 253 })),
				},
				{ additionalProperties: false },
			),
		),
		preview: Type.Optional(Type.Boolean()),
		path: Type.Optional(Type.String({ maxLength: 120 })),
		targetRequired: Type.Optional(Type.Boolean()),
		clarification: Type.Optional(Type.String({ maxLength: 240 })),
	},
	{ additionalProperties: false },
);

export function guidanceExecutionScope(execution: ContextExecutionSnapshot, branch: readonly SessionEntry[]): string {
	const contextChange = branch.findLast(entry => entry.type === "context_change");
	const { XCSH_API_URL, XCSH_NAMESPACE, XCSH_CONTEXT_NAME } = execution.environment;
	return createHash("sha256")
		.update(
			JSON.stringify([
				contextExecutionScope(execution),
				XCSH_API_URL,
				XCSH_NAMESPACE,
				XCSH_CONTEXT_NAME,
				contextChange?.id,
			]),
		)
		.digest("hex");
}

export const guidancePresentation: PluginPresentation<Static<typeof schema>, AgentToolResult<GuidanceReport>> = {
	result(result, options) {
		const report = result.details;
		if (report?.schemaVersion !== 1) {
			const text = result.content.flatMap(item => (item.type === "text" ? [item.text] : [])).join("\n");
			return { sections: [{ kind: "markdown", text }] };
		}
		if (report.clarification) return { sections: [{ kind: "markdown", text: report.clarification }] };
		const { target } = report.continuation.query;
		return {
			hasHiddenDetails: !options.expanded,
			expandedEvidence: "provided",
			sections: [
				{ kind: "markdown", text: report.goal },
				{
					kind: "fields",
					layout: "plain",
					previewFields: "all",
					values: {
						...(target ? { Resource: [target.namespace, target.name].filter(Boolean).join("/") } : {}),
						Scope: report.requestScope ? formatXcshRequestScope(report.requestScope) : "General guidance",
					},
				},
				...(options.expanded
					? [
							{ kind: "list" as const, title: "API fields", items: [...report.fields] },
							...(report.current.length
								? [
										{
											kind: "list" as const,
											title: "Observed configuration",
											items: report.current.map(row => `${row.field} · ${row.value}`),
										},
									]
								: []),
							...(report.reads.length
								? [
										{
											kind: "list" as const,
											title: "Configuration reads",
											items: report.reads.map(
												read => `GET ${read.path} · ${read.status ?? "unavailable"} · ${read.outcome}`,
											),
										},
									]
								: []),
							{ kind: "list" as const, title: "Verification", items: [...report.verification] },
							...(report.limitations.length
								? [{ kind: "list" as const, title: "Limitations", items: [...report.limitations] }]
								: []),
							{ kind: "list" as const, title: "Sources", items: [...report.sources] },
						]
					: []),
			],
		};
	},
};

const collections = {
	listener: "http_loadbalancers",
	pool: "origin_pools",
	"health-check": "healthchecks",
	"waf-policy": "app_firewalls",
} as const;

export class XcConfigurationGuidanceTool implements AgentTool<typeof schema, GuidanceReport> {
	readonly name = XC_GUIDANCE_NAME;
	readonly label = "XC configuration guidance";
	readonly description =
		"Read-only XC guidance, verification and previews for TLS, origin health, WAF and HTTP routing.";
	readonly parameters = schema;
	readonly presentation = guidancePresentation;
	readonly concurrency = "exclusive";

	constructor(private readonly session: ToolSession) {}

	async execute(
		_id: string,
		args: Static<typeof schema>,
		signal?: AbortSignal,
	): Promise<AgentToolResult<GuidanceReport>> {
		const execution = captureXcshToolExecution(this.session.settings);
		const branch = this.session.getSessionManager?.()?.getBranch() ?? [];
		const scope = guidanceExecutionScope(execution, branch);
		const question = this.session.getActiveHumanQuestion?.();
		const query = (question && guidanceIntent(question, branch, scope, "after-user")) || args;
		if (!Value.Check(schema, query))
			throw new Error("Supply a valid XC guidance family, goal and optional exact resource.");
		if (!(guidanceGoals[query.family] as readonly string[]).includes(query.goal))
			throw new Error("Choose a supported goal for the selected workflow.");
		if (query.path !== undefined && !guidancePath(query.path))
			throw new Error("Supply a literal request path without a query string.");
		const reads: GuidanceRead[] = [];
		let report: GuidanceReport | undefined;
		const target = query.target;
		if (target && !query.clarification && !query.targetRequired) {
			const { XCSH_API_URL, XCSH_API_TOKEN, XCSH_NAMESPACE } = execution.environment;
			const namespace = target.namespace ?? XCSH_NAMESPACE;
			if (
				!guidanceName(target.name) ||
				(target.namespace !== undefined && !guidanceName(target.namespace)) ||
				!acceptsGuidanceTarget(query.family, target.kind)
			)
				throw new Error("Supply one exact XC resource appropriate for the selected guidance.");
			if (guidanceName(namespace) && XCSH_API_URL && XCSH_API_TOKEN) {
				const boundQuery = { ...query, target: { ...target, namespace } };
				const client = new XCSHApiClient({
					apiUrl: XCSH_API_URL,
					apiToken: XCSH_API_TOKEN,
					delegatedTenant: execution.delegatedTenant,
				});
				const deadline = AbortSignal.timeout(15_000);
				const active = signal ? AbortSignal.any([signal, deadline]) : deadline;
				const read = async (resource: GuidanceTarget) => {
					if (!guidanceName(resource.namespace)) return;
					const path = `/api/config/namespaces/${resource.namespace}/${collections[resource.kind]}/${resource.name}`;
					const receipt: GuidanceRead = { target: resource, path, outcome: "unavailable" };
					reads.push(receipt);
					try {
						const response = await client.readGuidanceObject(path, active);
						receipt.status = response.status;
						const body = object(response.body);
						const metadata = object(body.metadata);
						if (
							response.status !== 200 ||
							!body.spec ||
							typeof body.spec !== "object" ||
							Array.isArray(body.spec)
						)
							return;
						if (metadata.name !== resource.name || metadata.namespace !== resource.namespace) {
							receipt.outcome = "identity-mismatch";
							return;
						}
						receipt.outcome = "verified";
						return object(body.spec);
					} catch {
						signal?.throwIfAborted();
					}
				};
				const spec = await read(boundQuery.target);
				const related = spec
					? (
							await Promise.all(
								relatedGuidanceTargets(boundQuery, spec).map(async resource => {
									const verified = await read(resource);
									return verified && { target: resource, spec: verified };
								}),
							)
						).filter(value => value !== undefined)
					: [];
				report = buildGuidance(boundQuery, spec ? { spec, related } : undefined, reads, scope);
				report.requestScope = xcshRequestScope(
					execution,
					reads.map(receipt => receipt.path),
				);
			}
		}
		report ??= buildGuidance(query, undefined, reads, scope);
		return { content: [{ type: "text", text: guidanceText(report) }], details: report };
	}
}
