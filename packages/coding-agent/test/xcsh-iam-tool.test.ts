import { expect, it } from "bun:test";
import type { AgentTool, AgentToolContext } from "@f5-sales-demo/pi-agent-core";
import { type TUI, visibleWidth } from "@f5-sales-demo/pi-tui";
import { ToolExecutionComponent } from "../src/modes/components/tool-execution";
import { initTheme } from "../src/modes/theme/theme";
import { iamCollections } from "../src/services/xcsh-iam-paths";
import { wrapToolWithMetaNotice } from "../src/tools/output-meta";
import { type IamToolReport, XcshIamTool } from "../src/tools/xcsh-iam";
import { formatIamReportText, iamReportView } from "../src/tools/xcsh-iam-renderer";

const base = "https://fixture.console.ves.volterra.io";
const token = "fixture-standard-api-token";
const contextName = "synthetic";
const environment = {
	XCSH_API_URL: base,
	XCSH_API_TOKEN: token,
	XCSH_LOGIN_PROFILE: contextName,
	XCSH_NAMESPACE: "sandbox",
};
const credential = {
	name: "report-fixture",
	user_email: "synthetic@example.test",
	type: "SERVICE_API_TOKEN",
	active: true,
	create_timestamp: "2026-12-20T12:30:00Z",
	expiry_timestamp: "2099-12-20T12:30:00Z",
	namespace_access: { namespace_role_map: {} },
	user_group_names: [],
	private_key: "fixture-secret-material",
};

function setup() {
	const settings = {
		get(key: string) {
			return key === "bash.environment" ? environment : key === "xcsh.loginAuthority" ? "profile" : undefined;
		},
	};
	return new XcshIamTool({ settings } as ConstructorParameters<typeof XcshIamTool>[0]);
}

it("sends only authenticated GETs, renders safe metadata and reuses Console list links for details", async () => {
	await initTheme();
	const original = globalThis.fetch;
	const seen: {
		path: string;
		method?: string;
		body?: RequestInit["body"];
		authorization: string | null;
		id: string | null;
	}[] = [];
	globalThis.fetch = (async (input: string, init?: RequestInit) => {
		const headers = new Headers(init?.headers);
		seen.push({
			path: String(input),
			method: init?.method,
			body: init?.body,
			authorization: headers.get("Authorization"),
			id: headers.get("X-Request-ID"),
		});
		return Response.json({ items: [credential], api_token: token });
	}) as unknown as typeof fetch;
	try {
		const tool = setup();
		const result = await tool.execute("fixture", {
			action: "show",
			collection: "serviceCredentials",
			name: credential.name,
			contextName,
		});
		expect(result.isError).toBeUndefined();
		const report = result.details!;
		expect(report.requests).toHaveLength(1);
		expect(seen).toEqual([
			{
				path: base + iamCollections.serviceCredentials.path,
				method: "GET",
				body: undefined,
				authorization: `APIToken ${token}`,
				id: report.requests[0]?.requestId ?? null,
			},
		]);
		expect(report.consoleLinks[0]).toMatchObject({
			type: "list",
			url: `${base}/web/workspaces/administration/iam/service_credentials`,
		});
		expect(formatIamReportText(result, 120)).toContain("/web/workspaces/administration/iam/service_credentials");
		expect(JSON.parse(result.content[0]!.type === "text" ? result.content[0]!.text : "{}")).toEqual(report);
		expect(JSON.stringify(result)).not.toMatch(/fixture-secret-material|fixture-standard-api-token|private_key/);
		expect(iamReportView(report, 145, false).sections?.[0]?.kind).toBe("table");
		expect(iamReportView(report, 36, false).sections?.[0]?.kind).toBe("fields");
		const card = new ToolExecutionComponent(
			"xcsh_iam",
			{ action: "show", collection: "serviceCredentials" },
			{},
			undefined,
			{ requestRender() {} } as TUI,
			"/tmp",
			"iam-report",
		);
		card.updateResult(result);
		for (const width of [36, 145]) {
			const rendered = card.render(width);
			expect(rendered.every(line => visibleWidth(line) <= width)).toBe(true);
			const joined = Bun.stripANSI(rendered.join("\n"));
			expect(joined).toContain("report-fixture");
			expect(joined).toContain("Credential Email");
			expect(joined).not.toMatch(/fixture-secret-material|fixture-standard-api-token/);
		}
	} finally {
		globalThis.fetch = original;
	}
});

it("discards results from a switched context and rejects invalid actions before fetching", async () => {
	const original = globalThis.fetch;
	let calls = 0;
	globalThis.fetch = (async () => {
		calls++;
		environment.XCSH_LOGIN_PROFILE = "switched";
		return Response.json({ items: [credential] });
	}) as unknown as typeof fetch;
	try {
		const tool = setup();
		const mutate = { action: "revoke", collection: "serviceCredentials", name: credential.name };
		expect((await tool.execute("mutation", mutate as Parameters<typeof tool.execute>[1])).isError).toBe(true);
		expect((await tool.execute("wrong-context", { action: "overview", contextName: "unselected" })).isError).toBe(
			true,
		);
		expect(calls).toBe(0);
		const result = await tool.execute("switched", { action: "list", collection: "serviceCredentials" });
		expect(result.isError).toBe(true);
		expect(result.details).toBeUndefined();
		expect(JSON.stringify(result.content)).toContain("active XC login profile changed");
		expect(calls).toBe(1);
	} finally {
		environment.XCSH_LOGIN_PROFILE = contextName;
		globalThis.fetch = original;
	}
});

it("keeps a large IAM inventory as complete local JSON", async () => {
	const original = globalThis.fetch;
	const user_groups = Array.from({ length: 18 }, (_, index) => ({
		name: `group-${index}`,
		description: `${"fixture description ".repeat(250)}fixture description end`,
		sync_mode: "SELF",
		usernames: [],
		namespace_roles: [],
	}));
	globalThis.fetch = (async () => Response.json({ user_groups })) as unknown as typeof fetch;
	try {
		const context = {
			sessionManager: {
				async saveArtifact() {
					throw new Error("IAM reports should be kept as JSON");
				},
			},
		} as unknown as AgentToolContext;
		const tool: AgentTool<XcshIamTool["parameters"], IamToolReport | undefined> = wrapToolWithMetaNotice(setup());
		const result = await tool.execute(
			"large-report",
			{ action: "list", collection: "groups" },
			undefined,
			undefined,
			context,
		);
		const content = result.content[0];
		expect(content?.type).toBe("text");
		if (content?.type !== "text") throw new Error("Expected an IAM JSON report.");
		expect(Buffer.byteLength(content.text)).toBeGreaterThan(50 * 1024);
		expect(JSON.parse(content.text)).toEqual(result.details);
		expect(result.details?.counts.returned).toBe(18);
		expect(result.details?.rows.at(-1)?.description).toEndWith("fixture description end");
	} finally {
		globalThis.fetch = original;
	}
});
