import type { AgentTool, AgentToolResult } from "@f5-sales-demo/pi-agent-core";
import { Markdown, Text } from "@f5-sales-demo/pi-tui";
import { type Static, Type } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";
import { getMarkdownTheme } from "../modes/theme/theme";
import { TENANT_OVERVIEW_TOOL } from "../routing/tenant-overview-intent";
import {
	captureXcshToolExecution,
	contextExecutionScope,
	isUnchangedConsoleExecution,
} from "../services/context-execution";
import { TenantOverview, type TenantOverviewQuery, type TenantOverviewReport } from "../services/tenant-overview";
import { formatOverviewScalar, tenantOverviewFieldIds, tenantOverviewFields } from "../services/tenant-overview-fields";
import { XCSH_API_TOKEN, XCSH_API_URL, XCSH_CONTEXT_NAME } from "../services/xcsh-env";
import type { ToolSession } from "./index";

const fieldId = Type.Union(tenantOverviewFieldIds.map(id => Type.Literal(id)));
const parameters = Type.Object(
	{
		mode: Type.Union([Type.Literal("overview"), Type.Literal("fields")]),
		fields: Type.Optional(Type.Array(fieldId, { minItems: 1, maxItems: tenantOverviewFieldIds.length })),
	},
	{ additionalProperties: false },
);

type ToolReport = TenantOverviewReport & { binding: string };
type ToolResult = AgentToolResult<ToolReport | undefined>;
const presentations = new WeakMap<ToolReport, TenantOverview>();
const presented = new WeakSet<ToolReport>();

export function takeTenantOverviewPresentation(details: unknown): TenantOverview | undefined {
	if (!details || typeof details !== "object") return;
	const report = details as ToolReport;
	const overview = presentations.get(report);
	if (overview) {
		presentations.delete(report);
		presented.add(report);
	}
	return overview;
}

export function tenantOverviewBinding(snapshot: Parameters<typeof contextExecutionScope>[0]): string | undefined {
	const scope = contextExecutionScope(snapshot);
	if (!scope || !snapshot) return;
	return JSON.stringify([snapshot.environment[XCSH_CONTEXT_NAME], scope, snapshot.delegatedTenant?.tenantId]);
}

function markdownValue(text: string): string {
	return text.replace(/\s+/g, " ").replace(/[\x60\\*_[\]<>~!]/g, "\\$&");
}

export function formatTenantOverviewReport(report: TenantOverviewReport): string {
	const multiple = report.fields.length > 1;
	const groups = new Map<string, string[]>();
	for (const field of report.fields) {
		const { group, label } = tenantOverviewFields[field.id];
		const rows = groups.get(group) ?? [];
		groups.set(group, rows);
		if ("status" in field) {
			const link = field.link ? " · [Open in XC Console](<" + field.link + ">)" : "";
			rows.push(label + " · " + field.status + link);
		} else if (typeof field.value === "object" && "rows" in field.value) {
			const { rows: addresses, incomplete } = field.value;
			const entries = addresses.map(([name, namespace, ipv4, ipv6, site]) => {
				const values = [ipv4, ipv6].filter(Boolean).map(value => markdownValue(value!));
				if (site) values.push("Virtual site " + markdownValue(site));
				return "- " + [markdownValue(namespace + "/" + name), ...values].join(" · ");
			});
			rows.push(label + " · " + (addresses.length ? addresses.length + " returned" : "No addresses returned"));
			if (entries.length) rows.push(entries.join("\n"));
			if (incomplete) rows.push("XC returned an incomplete inventory.");
		} else {
			rows.push(label + " · " + markdownValue(formatOverviewScalar(field.value)));
		}
	}
	const sections = [...groups].map(([group, rows]) => (multiple ? ["**" + group + "**", ...rows] : rows).join("  \n"));
	if (report.mode === "overview") sections.unshift("## Tenant Overview · " + markdownValue(report.tenant));
	return sections.join("\n\n");
}

export class XcshTenantOverviewTool implements AgentTool<typeof parameters> {
	readonly name = TENANT_OVERVIEW_TOOL;
	readonly label = "Tenant Overview";
	readonly description =
		"Read the active F5 XC Tenant Overview or selected fields: default IPv4/IPv6 VIPs, log storage, identity and branding, Login Options, credential expiry, tenant policies, support access, flow analysis, and Public IP inventory. Mode fields accepts registered field IDs. Mode overview returns the full view.";
	readonly parameters = parameters;
	readonly strict = false;
	readonly concurrency = "exclusive";

	constructor(private readonly session: ToolSession) {}

	async execute(_id: string, args: Static<typeof parameters>, signal?: AbortSignal): Promise<ToolResult> {
		if (!Value.Check(parameters, args) || (args.mode === "fields") !== Object.hasOwn(args, "fields"))
			throw new Error("Specify overview mode or registered Tenant Overview field IDs.");
		const query: TenantOverviewQuery =
			args.mode === "fields" ? { mode: "fields", fields: args.fields! } : { mode: "overview" };
		const snapshot = captureXcshToolExecution(this.session.settings);
		const binding = tenantOverviewBinding(snapshot);
		if (!binding || !snapshot.environment[XCSH_API_URL] || !snapshot.environment[XCSH_API_TOKEN]) {
			return {
				content: [{ type: "text", text: "Choose an F5 XC profile with /context first." }],
				details: undefined,
			};
		}
		const sessionId = this.session.getSessionId?.();
		const context = await this.session.getContextService?.();
		const controller = new AbortController();
		const bound = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
		const current = () =>
			!bound.aborted &&
			sessionId === this.session.getSessionId?.() &&
			isUnchangedConsoleExecution(this.session.settings, snapshot);
		const onContextChange = () => {
			if (!current()) controller.abort();
		};
		context?.onContextChange(onContextChange);
		try {
			if (!current()) throw new Error("The Tenant Overview request was superseded.");
			const view = new TenantOverview(snapshot, bound);
			const report = { ...(await view.query(query)), binding };
			if (!current()) throw new Error("The Tenant Overview request was superseded.");
			if (query.mode === "overview") presentations.set(report, view);
			return {
				content: [{ type: "text", text: formatTenantOverviewReport(report) }],
				details: report,
			};
		} finally {
			context?.offContextChange(onContextChange);
		}
	}
}

export const xcshTenantOverviewRenderer = {
	inline: true,
	mergeCallAndResult: true,
	renderCall: () => new Text("Reading Tenant Overview", 0, 0),
	renderResult(result: ToolResult) {
		if (result.details && presented.has(result.details)) return new Text("", 0, 0);
		const content = result.content[0];
		return new Markdown(content?.type === "text" ? content.text : "", 0, 0, getMarkdownTheme());
	},
};
