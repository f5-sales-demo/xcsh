import { beforeAll, expect, test } from "bun:test";
import type { AssistantMessage, ToolResultMessage } from "@f5-sales-demo/pi-ai";
import { type Component, parseSgrMouse, type TUI } from "@f5-sales-demo/pi-tui";
import { Settings } from "../src/config/settings";
import { ToolExecutionComponent, type ToolExecutionHandle } from "../src/modes/components/tool-execution";
import type { TranscriptSelectionOptions } from "../src/modes/components/transcript-selection";
import { TranscriptViewport } from "../src/modes/components/transcript-viewport";
import { EventController } from "../src/modes/controllers/event-controller";
import { getThemeByName, setThemeInstance } from "../src/modes/theme/theme";
import type { InteractiveModeContext } from "../src/modes/types";
import { UiHelpers } from "../src/modes/utils/ui-helpers";
import { formatTenantQuotaSummary } from "../src/services/tenant-quota-report";
import type { TenantQuotaReport } from "../src/services/tenant-quotas";
import { convertToLlm } from "../src/session/messages";
import type { SessionContext } from "../src/session/session-manager";
import { auditSummaryText } from "../src/tools/tls-audit";
import { namedReport, report as tlsReport } from "./fixtures/tls-readiness-report";

const call = { type: "toolCall", id: "quota-1", name: "xcsh_quotas", arguments: {} } as const;
const report: TenantQuotaReport = {
	tenant: "example-corp",
	targetNamespace: "demo-app",
	observedAt: "2026-01-01T00:00:00.000Z",
	completeness: "Complete for returned counters",
	key: "healthcheck",
	category: "objects",
	count: 3,
	rows: [
		{
			category: "objects",
			key: "healthcheck",
			used: 14,
			maximum: 80,
			description: "Health check configuration for a given cluster.",
			displayName: "Health Check",
		},
	],
	usage: { status: 200 },
	limits: { status: 200 },
	inventory: { namespace: "demo-app", count: 2 },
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

function quotaTranscript(children: Component[], selection?: TranscriptSelectionOptions): TranscriptViewport {
	const transcript = new TranscriptViewport(
		() => "fixture-session",
		() => "ctrl+o",
		selection ?? { copyOnRelease: false, copy: async () => ({ ok: false, error: "fixture" }), requestRender() {} },
	);
	for (const child of children) transcript.addChild(child);
	return transcript;
}

test("copies visible quota evidence after keyboard disclosure", async () => {
	const { ctx, children } = fixture();
	new UiHelpers(ctx).renderSessionContext({
		messages: [{ ...makeReply(""), content: [call], stopReason: "toolUse" }, result],
	} as SessionContext);
	const copies: string[] = [];
	const transcript = quotaTranscript(children, {
		copyOnRelease: true,
		copy: async text => {
			copies.push(text);
			return { ok: true, delivery: "copied" };
		},
		requestRender() {},
	});
	const width = 120;
	const height = 30;
	const paint = () => transcript.paint(transcript.project(transcript.render(width), height), 0, width, height);
	const evidence = "Health check configuration";
	expect(Bun.stripANSI(paint().join("\n"))).not.toContain(evidence);
	expect(transcript.toggleFocused()).toBe(true);
	const expanded = paint().map(line => Bun.stripANSI(line));
	const row = expanded.findIndex(line => line.includes(evidence));
	expect(row).toBeGreaterThanOrEqual(0);
	const col = expanded[row]!.indexOf(evidence);
	for (const [button, column, suffix] of [
		[0, col, "M"],
		[32, col + evidence.length - 1, "M"],
		[0, col + evidence.length - 1, "m"],
	] as const) {
		const event = parseSgrMouse(`\x1b[<${button};${column + 1};${row + 1}${suffix}`)!;
		transcript.routeMouse(event, row, column);
	}
	await Promise.resolve();
	expect(copies).toEqual([evidence]);
});

function expandQuotaCard(children: Component[]): string {
	const transcript = quotaTranscript(children);
	const folded = Bun.stripANSI(transcript.render(100).join("\n"));
	expect(folded).toContain("Show details");
	expect(folded).not.toContain("Tenant quota report");
	expect(transcript.toggleFocused()).toBe(true);
	return Bun.stripANSI(transcript.render(100).join("\n"));
}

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

test("live quota card keeps complete evidence under its own control alongside a recap", async () => {
	const { ctx, pendingTools, ui } = fixture();
	const card = new ToolExecutionComponent(call.name, {}, {}, undefined, ui, "/tmp", call.id);
	pendingTools.set(call.id, card);
	const controller = new EventController(ctx);
	const transcript = quotaTranscript([card]);
	expect(Bun.stripANSI(transcript.render(100).join("\n"))).toContain("Show details");
	expect(transcript.toggleFocused()).toBe(true);
	expect(Bun.stripANSI(transcript.render(100).join("\n"))).toContain("Hide details");

	await controller.handleEvent({
		type: "tool_execution_end",
		toolCallId: call.id,
		toolName: call.name,
		result,
		isError: false,
	});
	const complete = transcript.render(100);
	await controller.handleEvent({ type: "message_end", message: makeReply(repeated) });
	expect(transcript.render(100)).toEqual(complete);
	const plain = Bun.stripANSI(complete.join("\n"));
	expect(plain).toContain("Hide details");
	expect(plain).toMatch(/Health Check +14 +80 +66[^\n]*\n\s*│\s+healthcheck\b/);
	expect(plain).toContain("Health check configuration for a given cluster.");
	expect(plain).toContain("Requested 3 · Available 66 · Shortfall 0");
	expect(plain).toContain("Limits endpoint · HTTP 200");
	expect(plain).toContain("2 visible on the returned page");
	expect(transcript.toggleFocused()).toBe(true);
	const folded = Bun.stripANSI(transcript.render(100).join("\n"));
	expect(folded).toContain("Show details");
	expect(folded).toContain("Requested 3 · Available 66");
	expect(folded).not.toContain("Limits endpoint");
	expect(folded).not.toContain("2 visible on the returned page");
	expect(result.content[0]).toEqual({ type: "text", text: formatTenantQuotaSummary(report) });
});

test.each([
	["a complete recap", repeated, "stop"],
	["a partial reply", "Yes, 66 health checks remain.", "stop"],
	["missing inventory", "Of 80 health checks, 14 are used and 66 remain.", "stop"],
	["an empty reply", "", "stop"],
	["an interrupted reply", repeated, "aborted"],
] as const)("reconstructed quota card handles %s", (_name, answer, stopReason) => {
	const { ctx, children } = fixture();
	const assistantCall: AssistantMessage = {
		...makeReply(""),
		content: [call],
		stopReason: "toolUse",
		timestamp: 1,
	};
	const helpers = new UiHelpers(ctx);
	const savedResult = JSON.parse(JSON.stringify(result)) as ToolResultMessage;
	helpers.renderSessionContext({
		messages: [assistantCall, savedResult, makeReply(answer, stopReason)],
	} as SessionContext);
	const transcript = expandQuotaCard(children);
	expect(transcript).toMatch(/Health Check +14 +80 +66[^\n]*\n\s*│\s+healthcheck\b/);
	expect(transcript).toContain("Health check configuration");
});

test("quota clarification stays visible in the collapsed transcript after completion and restore", async () => {
	const question = "Which exact object quota key should I check for that quantity?";
	const clarification: ToolResultMessage = {
		...result,
		details: undefined,
		content: [{ type: "text", text: question }],
	};
	const live = fixture();
	const card = new ToolExecutionComponent(call.name, {}, {}, undefined, live.ui, "/tmp", call.id);
	live.children.push(card);
	live.pendingTools.set(call.id, card);
	const controller = new EventController(live.ctx);
	await controller.handleEvent({
		type: "tool_execution_end",
		toolCallId: call.id,
		toolName: call.name,
		result: clarification,
		isError: false,
	});
	const visible = (children: Component[]) =>
		Bun.stripANSI(quotaTranscript(children).render(42).join(" ")).replace(/\s+/g, " ");
	expect(visible(live.children)).toContain(question);
	const restored = fixture();
	new UiHelpers(restored.ctx).renderSessionContext({
		messages: [{ ...makeReply(""), content: [call], stopReason: "toolUse" }, clarification],
	} as SessionContext);
	expect(visible(restored.children)).toContain(question);
});

test("an earlier quota report stays complete after a later user turn", () => {
	const { ctx, children } = fixture();
	const sender: AssistantMessage = { ...makeReply(""), content: [call], stopReason: "toolUse", timestamp: 1 };
	new UiHelpers(ctx).renderSessionContext({
		messages: [sender, result, { role: "user", content: "Separate question", timestamp: 3 }, makeReply(repeated)],
	} as SessionContext);
	const transcript = expandQuotaCard(children);
	expect(transcript).toMatch(/Health Check +14 +80 +66[^\n]*\n\s*│\s+healthcheck\b/);
});

test("the local report completion neither flashes in live chat nor reappears on restore", async () => {
	const { ctx, children, pendingTools, ui } = fixture();
	const overview = { ...report, key: undefined, count: undefined, category: undefined, inventory: undefined };
	const text = formatTenantQuotaSummary(overview);
	const evidence = { ...result, details: overview, content: [{ type: "text" as const, text }] };
	const completion = { ...makeReply(text), preparedAnswerFor: call.name };
	const card = new ToolExecutionComponent(call.name, {}, {}, undefined, ui, "/tmp", call.id);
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
	const transcript = expandQuotaCard(restored.children);
	expect(transcript.match(/Tenant quota report/g)).toHaveLength(1);
	expect(transcript).toContain(overview.observedAt);
	expect(transcript).toContain("Selected namespace demo-app");
	expect(displayed).toEqual([sender, interpretation]);
});

test("the named configuration card replaces the historical prepared reply and keeps technical evidence expandable", () => {
	const { ctx, children } = fixture();
	const displayed: AssistantMessage[] = [];
	ctx.addMessageToChat = message => {
		if (message.role === "assistant") displayed.push(message);
	};
	const tlsCall = { ...call, name: "tls_audit", arguments: { loadBalancer: "edge" } };
	const sender: AssistantMessage = { ...makeReply(""), content: [tlsCall], stopReason: "toolUse" };
	const policy = namedReport.configuration!.policyEvidence!;
	const oldReply = [
		`**demo-app/edge** · ${policy.value} (configured at \`${policy.path}\`). [Policy definition](${policy.reference})`,
		"Configured HSTS · Enabled.",
		"Configured HTTP redirect · Disabled.",
		"Live TLS and HTTPS remain unverified.",
	].join("\n");
	const interpretation = makeReply("Review whether enabling the redirect is appropriate.");
	new UiHelpers(ctx).renderSessionContext({
		messages: [
			sender,
			{
				...result,
				toolCallId: tlsCall.id,
				toolName: tlsCall.name,
				content: [{ type: "text", text: auditSummaryText(namedReport) }],
				details: namedReport,
			},
			{ ...makeReply(oldReply), preparedAnswerFor: tlsCall.name },
			{ role: "user", content: "Please explain the evidence.", timestamp: 4 },
			interpretation,
		],
	} as SessionContext);
	const transcript = quotaTranscript(children);
	for (const width of [49, 144]) {
		const collapsed = transcript.render(width).map(Bun.stripANSI).join("\n");
		for (const value of ["demo-app/edge", "High", "PQC", "HSTS", "HTTP redirect", "Show details"])
			expect(collapsed).toContain(value);
		for (const value of [policy.path, policy.reference, "Configuration requests"])
			expect(collapsed).not.toContain(value);
	}
	expect(transcript.toggleFocused()).toBe(true);
	for (const width of [49, 144]) {
		const expanded = transcript.render(width).map(Bun.stripANSI).join("\n");
		for (const value of ["TLS policy source", "Configuration requests"]) expect(expanded).toContain(value);
		if (width === 144) {
			expect(expanded).toContain(policy.path);
			expect(expanded).toContain(policy.reference);
		}
	}
	expect(displayed).toEqual([sender, interpretation]);
});

test("restored model evidence is regenerated without changing or reviving journal output", () => {
	const oldSummary = "1 exhausted · 1 tight\naws_vpc_site · used 0 · limit 0 · remaining 0";
	const oldResult: ToolResultMessage = {
		...result,
		details: {
			...report,
			key: undefined,
			count: undefined,
			rows: [
				{ category: "objects", key: "aws_vpc_site", used: 0, maximum: 0 },
				{ category: "objects", key: "origin_pool", used: 1, maximum: 3 },
			],
		},
		content: [{ type: "text", text: oldSummary }],
	};
	const toolCall = { ...makeReply(""), content: [call], stopReason: "toolUse" as const };
	const local = { ...makeReply(oldSummary), preparedAnswerFor: call.name };
	const messages = [toolCall, oldResult, local];
	const before = JSON.stringify(messages);
	const projected = convertToLlm(messages);
	expect(projected).toHaveLength(2);
	expect(projected[1].content).toEqual([{ type: "text", text: formatTenantQuotaSummary(oldResult.details) }]);
	expect(JSON.stringify(projected)).toContain("No quota allocated");
	expect(JSON.stringify(projected)).toContain("Description unavailable");
	expect(JSON.stringify(projected)).toMatch(/aws_vpc_site.*Name AWS VPC Sites/i);
	expect(JSON.stringify(projected)).toContain("No pressure observed");
	expect(JSON.stringify(projected)).not.toContain("1 exhausted");
	expect(JSON.stringify(projected)).not.toContain("1 tight");
	expect(JSON.stringify(messages)).toBe(before);

	const pruned = { ...oldResult, prunedAt: 4, content: [{ type: "text" as const, text: "[Output truncated]" }] };
	expect(convertToLlm([toolCall, pruned, local]).map(message => message.content)).toEqual([[call], pruned.content]);
});

test("pre-rename quota messages use ordinary transcript projection", () => {
	const oldName = "xcsh_tenant_quotas";
	const oldCall = { ...call, name: oldName };
	const oldResult = { ...result, toolName: oldName };
	const sender = { ...makeReply(""), content: [oldCall], stopReason: "toolUse" as const };
	const reply = { ...makeReply("Previously captured quota report"), preparedAnswerFor: oldName };

	expect(convertToLlm([sender, oldResult, reply]).map(message => message.content)).toEqual([
		[oldCall],
		oldResult.content,
		reply.content,
	]);
});

test("an exact comparison echo stays visible live and on restore", async () => {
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
	const evidence: ToolResultMessage = { ...result, details: comparison, content: [{ type: "text", text }] };
	const live = fixture();
	const card = new ToolExecutionComponent(call.name, {}, {}, undefined, live.ui, "/tmp", call.id);
	live.children.push(card);
	live.pendingTools.set(call.id, card);
	const controller = new EventController(live.ctx);
	await controller.handleEvent({
		type: "tool_execution_end",
		toolCallId: call.id,
		toolName: call.name,
		result: evidence,
		isError: false,
	});
	await controller.handleEvent({ type: "message_start", message: echo });
	await controller.handleEvent({ type: "message_end", message: echo });
	expect(live.children).toHaveLength(2);
	expect(Bun.stripANSI(live.children[1]!.render(100).join("\n"))).toContain("endpoints disagree");

	const journal = [assistantCall, evidence, echo];
	new UiHelpers(ctx).renderSessionContext({ messages: journal } as SessionContext);
	expect(displayed).toEqual([assistantCall, echo]);
	expect(expandQuotaCard(children)).toContain("endpoints disagree");
	expect(journal[2]).toEqual(echo);
});

test("the saved TLS readiness card suppresses only its own local text and remains expandable", async () => {
	const { ctx, children, pendingTools, ui } = fixture();
	const tlsCall = { ...call, id: "tls-replay", name: "tls_audit", arguments: { inventory: "verify-all" } } as const;
	const text = auditSummaryText(tlsReport);
	const evidence = {
		...result,
		toolCallId: tlsCall.id,
		toolName: tlsCall.name,
		details: tlsReport,
		content: [{ type: "text" as const, text }],
	};
	const completion = { ...makeReply(text), preparedAnswerFor: tlsCall.name };
	const card = new ToolExecutionComponent(tlsCall.name, {}, {}, undefined, ui, "/tmp", tlsCall.id);
	children.push(card);
	pendingTools.set(tlsCall.id, card);
	const controller = new EventController(ctx);
	await controller.handleEvent({
		type: "tool_execution_end",
		toolCallId: tlsCall.id,
		toolName: tlsCall.name,
		result: evidence,
		isError: false,
	});
	await controller.handleEvent({ type: "message_start", message: completion });
	await controller.handleEvent({ type: "message_end", message: completion });
	expect(children).toEqual([card]);

	const restored = fixture();
	const displayed: AssistantMessage[] = [];
	restored.ctx.addMessageToChat = message => {
		if (message.role === "assistant") displayed.push(message);
	};
	const sender: AssistantMessage = { ...makeReply(""), content: [tlsCall], stopReason: "toolUse" };
	const interpretation = makeReply("The HTTP 404 came from the application.");
	new UiHelpers(restored.ctx).renderSessionContext({
		messages: [
			sender,
			JSON.parse(JSON.stringify(evidence)),
			completion,
			{ role: "user", content: "Please explain the evidence.", timestamp: 4 },
			interpretation,
		],
	} as SessionContext);
	const transcript = quotaTranscript(restored.children);
	const collapsed = transcript.render(49).map(Bun.stripANSI).join("\n");
	expect(collapsed).toContain("Show details");
	expect(collapsed).toContain("Authority coverage");
	expect(collapsed).toContain("PQC readiness by load balancer");
	expect(collapsed).toContain("listener-0.regional.example.test");
	expect(collapsed).toContain("HTTP 400");
	expect(collapsed).not.toContain("listener-2.regional.example.test");
	expect(collapsed).not.toContain("Configuration requests");
	expect(transcript.toggleFocused()).toBe(true);
	for (const width of [49, 144]) {
		const expanded = transcript.render(width).map(Bun.stripANSI).join("\n");
		expect(expanded.match(/TLS and PQC audit/g)).toHaveLength(1);
		expect(expanded).toContain("listener-2.regional.example.test");
		expect(expanded).toContain("Configuration requests");
	}
	expect(displayed).toEqual([sender, interpretation]);
});
