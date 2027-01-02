import { describe, expect, it, spyOn } from "bun:test";
import { Settings } from "../src/config/settings";
import { prepareSupportWorkflow } from "../src/routing/support-chat-workflow";
import { supportQuotaClauses } from "../src/routing/support-quota-clauses";
import { captureContextExecution, setContextExecutionDelegatedTenant } from "../src/services/context-execution";
import { queryTenantQuotas } from "../src/services/tenant-quotas";
import type { FetchFn } from "../src/services/xcsh-api-client";
import { SupportService } from "../src/services/xcsh-support";
import { SupportCaseAnalysis, type SupportModel } from "../src/services/xcsh-support-analysis";
import { supportAnalysisLines } from "../src/services/xcsh-support-presentation";
import { verifySupportQuota } from "../src/services/xcsh-support-quota";
import type { ToolSession } from "../src/tools";
import { kPrepareSupportWorkflow, XcshSupportTool } from "../src/tools/xcsh-support";

describe("Support workflow routing", () => {
	it.each([
		"Summarize the recent tickets",
		"Give me an overview of the support cases",
		"Can you recap our latest XC Support requests?",
		"What's the status of our support tickets at a glance?",
	])("routes a collection summary: %s", question => {
		expect(prepareSupportWorkflow(question)).toEqual({
			action: "overview",
			limit: 3,
			listQuestion: expect.any(String),
		});
	});

	it("retains the list filters while extracting a smaller count", () => {
		expect(prepareSupportWorkflow("Summarize my two closed Support tickets about DNS.")).toEqual({
			action: "overview",
			limit: 2,
			listQuestion: "List my closed Support tickets about DNS.",
		});
	});

	it("resolves ordinals, asks on ambiguity, and honors explicit case IDs", () => {
		const reference = { orderedCaseIds: ["01234568", "01234567", "01234566"] };
		expect(prepareSupportWorkflow("Open the second one.", reference)).toEqual({
			action: "open",
			caseId: "01234567",
		});
		expect(prepareSupportWorkflow("What did Support say about that case?", reference)).toEqual({ action: "reply" });
		expect(prepareSupportWorkflow("What did Support say about that case?", { caseId: "01234567" })).toEqual({
			action: "reply",
			caseId: "01234567",
		});
		expect(prepareSupportWorkflow("Verify the fix in case 01234566.", { caseId: "01234567" })).toEqual({
			action: "verify",
			caseId: "01234566",
		});
		expect(prepareSupportWorkflow("Now verify the fix")).toEqual({ action: "verify" });
		expect(prepareSupportWorkflow("What is the resolution?", { caseId: "01234567" })).toBeUndefined();
		expect(prepareSupportWorkflow("Now verify it", { caseId: "01234567", quotaCase: true })).toEqual({
			action: "verify-quota",
			caseId: "01234567",
		});
	});

	it("prepares an exact status and update-time read without changing full case requests", () => {
		for (const question of [
			"What is the status and last update of Support case 01234567?",
			"Read only the last update time and status for case #01234567.",
			"Show Support ticket 01234567's status and last update only.",
		]) {
			expect(prepareSupportWorkflow(question)).toEqual({ action: "status", caseId: "01234567" });
		}
		expect(prepareSupportWorkflow("Open Support case 01234567.")).toEqual({ action: "open", caseId: "01234567" });
		expect(
			prepareSupportWorkflow("Show status and last update for case 01234567 and read its comments."),
		).toBeUndefined();
	});

	it("admits dependent quota verification as a single workflow", () => {
		expect(prepareSupportWorkflow("Check case 01234567 for the quota increase request and verify it.")).toEqual({
			action: "verify-quota",
			caseId: "01234567",
		});
		expect(prepareSupportWorkflow("Verify the quotas were increased", { caseId: "01234567" })).toEqual({
			action: "verify-quota",
			caseId: "01234567",
		});
		expect(prepareSupportWorkflow("Summarize case 01234567 and show quotas")).toBeUndefined();
		expect(prepareSupportWorkflow("Show quotas and close case 01234567")).toBeUndefined();
		expect(prepareSupportWorkflow("Summarize the recent tickets in another tenant")).toBeUndefined();
	});
});

const api = "https://demo.console.ves.volterra.io";
const token = "synthetic-context-credential";
const base = "/api/web/namespaces/system";
const admin = base + "/admin/customer_supports";
const collection = base + "/customer_supports";
const caseId = "01234567";
const otherId = "01234568";
const mostRecentId = "01234569";
const comments = base + "/customer_support/demo-" + caseId + "/comments";
const usage = base + "/quota/usage";
const configured = base + "/quota/limits";
const now = Date.parse("2026-12-29T13:00:00Z");

function settingsForFixture() {
	return Settings.isolated({
		"bash.environment": {
			XCSH_API_URL: api,
			XCSH_API_TOKEN: token,
			XCSH_NAMESPACE: "default",
			XCSH_LOGIN_PROFILE: "fixture",
		},
		"xcsh.loginAuthority": "profile",
	});
}

function supportFixture(response: (path: string, method: string) => Response) {
	const settings = settingsForFixture();
	const seen: string[] = [];
	const fetch: FetchFn = async (url, init) => {
		const path = new URL(String(url)).pathname;
		expect(new Headers(init?.headers).get("authorization")).toBe("APIToken " + token);
		const method = init?.method ?? "GET";
		expect(method === "GET" || (method === "POST" && path.endsWith("/audit_logs"))).toBeTrue();
		seen.push(path);
		return response(path, method);
	};
	return { settings, seen, fetch };
}

function listItem(id: string, created: string, updated?: string) {
	const spec = {
		tp_id: id,
		subject: "Synthetic DNS issue",
		created_at: created,
		update_at: updated,
		status: id === caseId ? "STATUS_CLOSED" : "STATUS_OPEN",
		priority: id === otherId ? "PRIORITY_HIGH" : "PRIORITY_NORMAL",
	};
	return { name: "demo-" + id, get_spec: spec };
}

function toolSession(settings: ReturnType<typeof settingsForFixture>) {
	let question: string | null = null;
	let branch: unknown[] = [];
	const manager = { getBranch: () => branch };
	const setQuestion = (value: string | null) => {
		question = value;
	};
	const setBranch = (...entries: unknown[]) => {
		branch = entries;
	};
	const resultEntry = (id: string, isError = false) => ({
		type: "message",
		message: { role: "toolResult", toolName: "xcsh_support", toolCallId: id, isError },
	});
	const session = {
		settings,
		getSessionId: () => "synthetic-branch",
		getSessionManager: () => manager,
		getActiveHumanQuestion: () => question,
		requestSupportSynopsis: async () => '{"synopsis":"Synthetic evidence synopsis.","engineerReply":null}',
	} as unknown as ToolSession;
	return { session, setQuestion, setBranch, resultEntry };
}

describe("Support overview and case binding", () => {
	it("runs one list plus bounded details and replies in update order, with coverage and case IDs", async () => {
		const items = [
			listItem(otherId, "2026-12-27T00:00:00Z"),
			listItem(caseId, "2026-11-21T00:00:00Z", "2026-12-28T00:00:00Z"),
			listItem(mostRecentId, "2026-12-21T00:00:00Z", "2026-12-29T00:00:00Z"),
			listItem("01234566", "2026-12-26T00:00:00Z", "2026-12-28T00:00:00Z"),
		];
		const { settings, fetch, seen } = supportFixture(path => {
			if (path === admin) return Response.json({ items, has_more: true });
			const item = items.find(item => path === collection + "/" + item.get_spec.tp_id);
			if (item) return Response.json({ metadata: { name: item.name, namespace: "system" }, spec: item.get_spec });
			if (path === comments) return Response.json({}, { status: 403 });
			return Response.json({ comments: [], all_comments_returned: true });
		});
		const { session, setBranch, resultEntry, setQuestion } = toolSession(settings);
		const tool = new XcshSupportTool(session, fetch);
		setQuestion("Summarize the recent tickets");
		const overview = await tool.execute("overview", { action: "overview", scope: "admin", limit: 3 });
		const overviewText = overview.content[0];
		expect(overviewText.type).toBe("text");
		if (overviewText.type !== "text") return;
		expect(overviewText.text).toContain("Closed 1 · Open 3");
		expect(overviewText.text).toContain("Noteworthy priorities · High 1");
		expect(overviewText.text).toContain("Partial results");
		expect(overviewText.text).toContain("HTTP 403");
		expect(overviewText.text).toContain("Synthetic evidence synopsis");
		expect(seen).toEqual([
			admin,
			collection + "/" + mostRecentId,
			base + "/customer_support/demo-" + mostRecentId + "/comments",
			collection + "/01234566",
			base + "/customer_support/demo-01234566/comments",
			collection + "/" + caseId,
			comments,
		]);
		const overviewEntry = resultEntry("overview");
		setBranch(overviewEntry);
		const ambiguous = tool[kPrepareSupportWorkflow]("What did Support say about that case?");
		expect(ambiguous).toEqual({ action: "reply" });
		setQuestion("What did Support say about that case?");
		await tool.execute("clarification", { action: "reply" });
		expect(seen).toHaveLength(7);
		setQuestion("Open the second one");
		const second = tool[kPrepareSupportWorkflow]("Open the second one");
		expect(second).toEqual({ action: "open", caseId: "01234566" });
		await tool.execute("open", { action: "open", caseId: "01234566" });
		setBranch(overviewEntry, resultEntry("open"));
		expect(tool[kPrepareSupportWorkflow]("Now verify the fix")).toEqual({ action: "verify", caseId: "01234566" });
		setBranch(overviewEntry);
		expect(tool[kPrepareSupportWorkflow]("Now verify the fix")).toEqual({ action: "verify" });

		// A profile can change its route even if the endpoint and tenant stay the same.
		setContextExecutionDelegatedTenant(settings, api, undefined, true);
		expect(tool[kPrepareSupportWorkflow]("Open the second one")).toEqual({ action: "open" });
		expect(tool[kPrepareSupportWorkflow]("Open case " + caseId)).toEqual({ action: "open", caseId });
	});

	it("rejects an unbound status action or a different case before any request", async () => {
		const { settings, fetch, seen } = supportFixture(() => Response.json({}));
		const { session, setQuestion } = toolSession(settings);
		const tool = new XcshSupportTool(session, fetch);
		await expect(tool.execute("unbound", { action: "status", caseId })).rejects.toThrow("requested");
		setQuestion("Show the status and last update of case " + caseId + ".");
		await expect(tool.execute("wrong-case", { action: "status", caseId: otherId })).rejects.toThrow("requested");
		expect(seen).toEqual([]);
	});

	it("uses only the requested personal list and preserves an empty result", async () => {
		const { settings, fetch, seen } = supportFixture(() => Response.json({ items: [] }));
		const tool = new XcshSupportTool(toolSession(settings).session, fetch);
		const result = await tool.execute("empty", {
			action: "overview",
			scope: "standard",
			filter: "closed",
			search: "DNS",
			limit: 1,
		});
		expect(result.content[0]).toMatchObject({ text: expect.stringContaining("No closed tickets matching") });
		expect(seen).toEqual([collection]);
	});

	it("keeps independent workflow clauses in user order", () => {
		expect(
			supportQuotaClauses("Summarize the recent tickets and show the public virtual host quota")?.clauses.map(
				part => part.domain,
			),
		).toEqual(["support", "quota"]);
		expect(
			supportQuotaClauses("Show the public virtual host quota and summarize the recent tickets")?.clauses.map(
				part => part.domain,
			),
		).toEqual(["quota", "support"]);
	});
});

function limitBody(maximum: number, isUsage: boolean) {
	return {
		objects: {
			"virtual_host.public": {
				...(isUsage ? { usage: { current: 6 } } : {}),
				limit: { maximum },
			},
		},
	};
}

function detail(description: string) {
	return {
		action: "get" as const,
		tenant: "demo",
		case: { caseId, namespace: "default", createdAt: "2026-11-20T00:00:00Z", subject: "Synthetic report" },
		description,
	};
}

const noReplies = { coverage: "complete" as const, comments: [] };

describe("Support quota verification", () => {
	const request = "Please increase the public virtual host quota from 10 to 20.";
	it.each([
		[20, 20, 200, "meets the documented target", "exceeds the documented prior limit"],
		[15, 15, 200, "falls short of the documented target", "exceeds the documented prior limit"],
		[25, 20, 200, "XC endpoints disagree", "Target and increase are unverified"],
		[20, 20, 403, "configured limits HTTP 403", "Target and increase are unverified"],
	] as const)(
		"reports endpoints for usage %d and configured %d, status %d",
		async (u, c, status, expected, increase) => {
			const wire: string[] = [];
			const settings = settingsForFixture();
			const fetch = spyOn(globalThis, "fetch").mockImplementation(
				Object.assign(
					async (url: string | URL | Request, init?: RequestInit) => {
						expect(init?.method).toBe("GET");
						const path = new URL(String(url)).pathname;
						wire.push(path);
						return Response.json(path === usage ? limitBody(u, true) : limitBody(c, false), {
							status: path === usage ? 200 : status,
						});
					},
					{ preconnect: () => {} },
				),
			);
			try {
				const outcome = await verifySupportQuota(detail(request), noReplies, query =>
					queryTenantQuotas(captureContextExecution(settings), query),
				);
				expect(outcome.join("\n")).toContain(expected);
				expect(outcome.join("\n")).toContain(increase);
				expect(wire).toEqual([usage, configured]);
			} finally {
				fetch.mockRestore();
			}
		},
	);

	it("reads the case and replies first, and rechecks fresh limits on a follow-up", async () => {
		const { settings, seen } = supportFixture(() => Response.json({}));
		const { session, setBranch, resultEntry, setQuestion } = toolSession(settings);
		let maximum = 20;
		const fetch = spyOn(globalThis, "fetch").mockImplementation(
			Object.assign(
				async (url: string | URL | Request, init?: RequestInit) => {
					expect(init?.method).toBe("GET");
					const path = new URL(String(url)).pathname;
					seen.push(path);
					if (path === collection + "/" + caseId)
						return Response.json({
							metadata: { name: "demo-" + caseId },
							spec: { tp_id: caseId, description: request },
						});
					if (path === comments) return Response.json({ comments: [], all_comments_returned: true });
					return Response.json(limitBody(maximum, path === usage));
				},
				{ preconnect: () => {} },
			),
		);
		try {
			const tool = new XcshSupportTool(session, fetch);
			setQuestion("Check case " + caseId + " for the quota increase request and verify it.");
			const first = await tool.execute("verify", { action: "verify-quota", caseId });
			expect(first.content[0]).toMatchObject({ text: expect.stringContaining("meets the documented target") });
			setBranch(resultEntry("verify"));
			setQuestion("Verify the quotas were increased");
			const again = tool[kPrepareSupportWorkflow]("Verify the quotas were increased");
			expect(again).toEqual({ action: "verify-quota", caseId });
			maximum = 12;
			const second = await tool.execute("again", { action: "verify-quota", caseId });
			expect(second.content[0]).toMatchObject({ text: expect.stringContaining("falls short") });
			expect(seen).toEqual([
				collection + "/" + caseId,
				comments,
				usage,
				configured,
				collection + "/" + caseId,
				comments,
				usage,
				configured,
			]);
		} finally {
			fetch.mockRestore();
		}
	});

	it("asks for the counter or target before dispatch and discloses an undocumented prior", async () => {
		const ambiguous = await verifySupportQuota(
			detail(request + "\nPlease increase the health check quota to 20."),
			noReplies,
			async () => {
				throw new Error("Unexpected quota read");
			},
		);
		expect(ambiguous.join("\n")).toContain("Which exact quota counter");
		const unproven = await verifySupportQuota(
			detail("Increase the public virtual host quota to 20."),
			noReplies,
			async query => ({
				report: {
					tenant: "demo",
					observedAt: "2026-12-29T13:00:00Z",
					completeness: "Complete",
					usage: { status: 200 },
					limits: { status: 200 },
					rows: [
						{
							category: "objects",
							key: query.key!,
							used: 6,
							comparison: { outcome: "agrees", configuredMaximum: 20 },
						},
					],
				},
			}),
		);
		expect(unproven.join("\n")).toContain("meets the documented target");
		expect(unproven.join("\n")).toContain("does not document a prior limit");
	});
});

describe("Support fix verification", () => {
	const name = "dns-edge";
	const config = "/api/config/dns/namespaces/default/dns_load_balancers/" + name;
	const health = "/api/data/namespaces/default/dns_load_balancers/health_status";
	const reported =
		"DNS load balancer dns-edge in namespace default was unhealthy.\nVirtual host: edge.example.com\nExpected dns-edge spec.record_type to be A.";
	const clue = { kind: "dns-load-balancer", match: "exact", name, quote: "DNS load balancer dns-edge" };
	const expectation = {
		resource: name,
		field: "spec.record_type",
		value: "A",
		quote: "Expected dns-edge spec.record_type to be A.",
	};

	it.each([
		["A", "HEALTH_STATUS_HEALTHY", "Matches the reported setting", "Reported DNS health recovered"],
		["AAAA", "HEALTH_STATUS_UNHEALTHY", "Differs from the reported setting", "Reported DNS health has not recovered"],
	] as const)(
		"compares %s and verifies exact DNS health %s",
		async (recordType, state, configVerdict, healthVerdict) => {
			const { settings, fetch, seen } = supportFixture(path => {
				if (path === "/api/web/namespaces/default")
					return Response.json({ metadata: { name: "default" }, spec: {} });
				if (path === config)
					return Response.json({ metadata: { name, namespace: "default" }, spec: { record_type: recordType } });
				return Response.json({
					items: [
						{
							name,
							virtual_host: "wrong.example.com",
							status: [{ timestamp: now / 1000, value: "HEALTH_STATUS_HEALTHY" }],
						},
						{
							name,
							virtual_host: "edge.example.com",
							status: [{ timestamp: (now - 1000) / 1000, value: state }],
						},
					],
				});
			});
			const model: SupportModel = async phase => {
				expect(phase).toBe("plan");
				return { clues: [] };
			};
			const service = new SupportService(settings, captureContextExecution(settings), fetch);
			const result = await new SupportCaseAnalysis(service, detail(reported), noReplies, model, () => now, true).run(
				new AbortController().signal,
			);
			const lines = supportAnalysisLines(result).join("\n");
			for (const expected of [
				configVerdict,
				healthVerdict,
				"[case, health-1]",
				"Audit history · Unverified",
				"last 30 days",
			])
				expect(lines).toContain(expected);
			expect(seen).toEqual(["/api/web/namespaces/default", config, health]);
		},
	);

	it("waits for a resource selection and leaves unsupported symptoms unverified", async () => {
		const { settings, fetch, seen } = supportFixture(path => {
			if (path === "/api/web/namespaces/default") return Response.json({ metadata: { name: "default" }, spec: {} });
			return Response.json({ metadata: { name, namespace: "default" }, spec: { record_type: "A" } });
		});
		const service = new SupportService(settings, captureContextExecution(settings), fetch);
		const model: SupportModel = async () => ({
			clues: [clue, { ...clue, name: "dns-alt", quote: "DNS load balancer dns-alt" }],
			expectation,
		});
		const job = new SupportCaseAnalysis(
			service,
			detail(
				"DNS load balancer dns-edge or DNS load balancer dns-alt returned a wrong DNS answer.\n" +
					expectation.quote,
			),
			noReplies,
			model,
			() => now,
			true,
		);
		const signal = new AbortController().signal;
		const first = await job.run(signal);
		expect(first.choices?.map(choice => choice.name)).toEqual(["dns-edge", "dns-alt"]);
		expect(seen).toEqual(["/api/web/namespaces/default"]);
		const selected = await job.run(signal, undefined, "dns-load-balancer default/dns-edge");
		expect(supportAnalysisLines(selected).join("\n")).toContain("No scoped health observation directly tested");
		expect(seen).toEqual(["/api/web/namespaces/default", config]);
	});
});
