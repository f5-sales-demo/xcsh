import { beforeAll, expect, test } from "bun:test";
import type { AssistantMessage, ToolResultMessage } from "@f5-sales-demo/pi-ai";
import type { Component, TUI } from "@f5-sales-demo/pi-tui";
import { Settings } from "../src/config/settings";
import { ToolExecutionComponent, type ToolExecutionHandle } from "../src/modes/components/tool-execution";
import { EventController } from "../src/modes/controllers/event-controller";
import { getThemeByName, setThemeInstance } from "../src/modes/theme/theme";
import type { InteractiveModeContext } from "../src/modes/types";
import { UiHelpers } from "../src/modes/utils/ui-helpers";
import { formatTenantQuotaSummary, type TenantQuotaReport } from "../src/services/tenant-quotas";
import type { SessionContext } from "../src/session/session-manager";

const call = { type: "toolCall", id: "quota-1", name: "xcsh_tenant_quotas", arguments: {} } as const;
const report: TenantQuotaReport = {
	tenant: "fixture",
	targetNamespace: "application",
	observedAt: "2026-01-01T00:00:00.000Z",
	completeness: "Complete for returned counters",
	key: "healthcheck",
	category: "objects",
	count: 3,
	rows: [{ category: "objects", key: "healthcheck", used: 14, maximum: 80 }],
	usage: { status: 200 },
	limits: { status: 200 },
	inventory: { namespace: "application", count: 2 },
};
const result: ToolResultMessage = {
	role: "toolResult",
	toolCallId: call.id,
	toolName: call.name,
	content: [{ type: "text", text: formatTenantQuotaSummary(report) }],
	details: report,
	isError: false,
	timestamp: 2,
};
const repeated = "Of 80 health checks, 14 are used and 66 remain. The application inventory has 2.";
const makeReply = (text: string, stopReason: AssistantMessage["stopReason"] = "stop"): AssistantMessage => ({
	role: "assistant",
	api: "openai-responses",
	provider: "openai",
	model: "synthetic",
	usage: {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	},
	stopReason,
	content: [{ type: "text", text }],
	timestamp: 3,
});

beforeAll(async () => {
	await Settings.init({ inMemory: true });
	setThemeInstance((await getThemeByName("xcsh-dark"))!);
});

function fixture() {
	const children: Component[] = [];
	const pendingTools = new Map<string, ToolExecutionHandle>();
	const ui = { requestRender() {} } as TUI;
	const ctx = {
		isInitialized: true,
		ui,
		pendingTools,
		session: { getToolByName: () => undefined },
		sessionManager: { getBranch: () => [], getCwd: () => "/tmp" },
		chatContainer: { children, addChild: (child: Component) => children.push(child) },
		statusLine: { invalidate() {} },
		updateEditorTopBorder() {},
		addMessageToChat() {},
	} as unknown as InteractiveModeContext;
	return { ctx, pendingTools, children, ui };
}

test("live quota card moves repeated figures into expandable evidence", async () => {
	const { ctx, pendingTools, ui } = fixture();
	const card = new ToolExecutionComponent(call.name, {}, {}, undefined, ui, "/tmp");
	pendingTools.set(call.id, card);
	const controller = new EventController(ctx);

	await controller.handleEvent({
		type: "tool_execution_end",
		toolCallId: call.id,
		toolName: call.name,
		result,
		isError: false,
	});
	expect(Bun.stripANSI(card.render(100).join("\n"))).toContain("remaining 66");

	await controller.handleEvent({ type: "message_end", message: makeReply(repeated) });
	const collapsed = Bun.stripANSI(card.render(100).join("\n"));
	expect(collapsed).toContain("Expand for quota report");
	expect(collapsed).not.toContain("remaining 66");

	card.setExpanded(true);
	const expanded = Bun.stripANSI(card.render(100).join("\n"));
	expect(expanded).toMatch(/healthcheck +14 +80 +66/);
	expect(expanded).toContain("Requested 3 · Available 66 · Shortfall 0");
	expect(expanded).toContain("Limits endpoint · HTTP 200");
	expect(expanded).toContain("2 visible on the returned page");
	expect(result.content[0]).toEqual({ type: "text", text: formatTenantQuotaSummary(report) });
});

test.each([
	["a complete recap", repeated, "stop", true],
	["a partial reply", "Yes, 66 health checks remain.", "stop", false],
	["missing inventory", "Of 80 health checks, 14 are used and 66 remain.", "stop", false],
	["an empty reply", "", "stop", false],
	["an interrupted reply", repeated, "aborted", false],
] as const)("reconstructed quota card handles %s", (_name, answer, stopReason, condensed) => {
	const { ctx, children } = fixture();
	const assistantCall: AssistantMessage = {
		...makeReply(""),
		content: [call],
		stopReason: "toolUse",
		timestamp: 1,
	};
	const helpers = new UiHelpers(ctx);
	helpers.renderSessionContext({ messages: [assistantCall, result, makeReply(answer, stopReason)] } as SessionContext);
	const transcript = Bun.stripANSI(children.flatMap(child => child.render(100)).join("\n"));
	expect(transcript.includes("Expand for quota report")).toBe(condensed);
	expect(transcript.includes("remaining 66")).toBe(!condensed);
});

test("a later user turn cannot collapse an earlier quota report", () => {
	const { ctx, children } = fixture();
	const sender: AssistantMessage = { ...makeReply(""), content: [call], stopReason: "toolUse", timestamp: 1 };
	new UiHelpers(ctx).renderSessionContext({
		messages: [sender, result, { role: "user", content: "Separate question", timestamp: 3 }, makeReply(repeated)],
	} as SessionContext);
	const transcript = Bun.stripANSI(children.flatMap(child => child.render(100)).join("\n"));
	expect(transcript).toContain("remaining 66");
	expect(transcript).not.toContain("Expand for quota report");
});

test("the local report completion neither flashes in live chat nor reappears on restore", async () => {
	const { ctx, children, pendingTools, ui } = fixture();
	const overview = { ...report, key: undefined, count: undefined, category: undefined, inventory: undefined };
	const text = formatTenantQuotaSummary(overview);
	const evidence = { ...result, details: overview, content: [{ type: "text" as const, text }] };
	const completion = { ...makeReply(text), preparedAnswerFor: call.name };
	const card = new ToolExecutionComponent(call.name, {}, {}, undefined, ui, "/tmp");
	children.push(card);
	pendingTools.set(call.id, card);
	const controller = new EventController(ctx);
	await controller.handleEvent({
		type: "tool_execution_end",
		toolCallId: call.id,
		toolName: call.name,
		result: evidence,
		isError: false,
	});
	await controller.handleEvent({ type: "message_start", message: completion });
	expect(children).toEqual([card]);
	await controller.handleEvent({ type: "message_end", message: completion });
	expect(children).toEqual([card]);

	const restored = fixture();
	const displayed: AssistantMessage[] = [];
	restored.ctx.addMessageToChat = message => {
		if (message.role === "assistant") displayed.push(message);
	};
	const sender: AssistantMessage = { ...makeReply(""), content: [call], stopReason: "toolUse" };
	const interpretation = makeReply("Request more capacity before the next launch.");
	new UiHelpers(restored.ctx).renderSessionContext({
		messages: [
			sender,
			evidence,
			completion,
			{ role: "user", content: "What do you recommend?", timestamp: 4 },
			interpretation,
		],
	} as SessionContext);
	const transcript = Bun.stripANSI(restored.children.flatMap(child => child.render(100)).join("\n"));
	expect(transcript.match(/Tenant quota report/g)).toHaveLength(1);
	expect(transcript).toContain(overview.observedAt);
	expect(transcript).toContain("Selected namespace application");
	expect(displayed).toEqual([sender, interpretation]);
});

test("an exact comparison echo is omitted from restored display and preserved in the journal", () => {
	const { ctx, children } = fixture();
	const displayed: AssistantMessage[] = [];
	ctx.addMessageToChat = message => {
		if (message.role === "assistant") displayed.push(message);
	};
	const assistantCall: AssistantMessage = { ...makeReply(""), content: [call], stopReason: "toolUse", timestamp: 1 };
	const comparison = {
		...report,
		verifyLimits: true,
		rows: [
			{
				category: "objects" as const,
				key: "healthcheck",
				used: 14,
				maximum: null,
				comparison: { outcome: "conflict" as const, usageMaximum: 80, configuredMaximum: 60 },
			},
		],
	};
	const text = formatTenantQuotaSummary(comparison);
	const echo = makeReply(text);
	const journal = [assistantCall, { ...result, details: comparison, content: [{ type: "text", text }] }, echo];
	new UiHelpers(ctx).renderSessionContext({ messages: journal } as SessionContext);
	expect(displayed).toEqual([assistantCall]);
	expect(Bun.stripANSI(children.flatMap(child => child.render(100)).join("\n"))).toContain("endpoints disagree");
	expect(journal[2]).toEqual(echo);
});
