import { afterAll, beforeAll, describe, expect, test, vi } from "bun:test";
import type { AgentMessage } from "@f5-sales-demo/pi-agent-core";
import { Container, parseSgrMouse, Spacer, visibleWidth } from "@f5-sales-demo/pi-tui";
import { _resetSettingsForTest, Settings } from "../../../src/config/settings";
import { TranscriptViewport } from "../../../src/modes/components/transcript-viewport";
import { consoleLinkForeground, initTheme } from "../../../src/modes/theme/theme";
import type { InteractiveModeContext } from "../../../src/modes/types";
import { UiHelpers } from "../../../src/modes/utils/ui-helpers";
import { inventoryMarkdownMessage, inventoryMessage } from "../../../src/session/http-load-balancer-inventory";
import type { SessionContext } from "../../../src/session/session-manager";

function baseCtx(): InteractiveModeContext {
	return {
		settings: Settings.instance,
		chatContainer: new Container(),
		pendingTools: new Map(),
		ui: { requestRender: vi.fn() },
		sessionManager: { getCwd: () => "/tmp", getBranch: () => [] },
		session: { getToolByName: () => undefined },
		statusLine: { invalidate: vi.fn() },
		updateEditorBorderColor: vi.fn(),
		addMessageToChat: vi.fn(),
		toolOutputExpanded: false,
		getUserMessageText: () => "",
		optimisticUserMessageSignature: undefined,
	} as unknown as InteractiveModeContext;
}

function emptySessionContext(messages: AgentMessage[]): SessionContext {
	return {
		messages,
		models: {},
		injectedTtsrRules: [],
		mode: "plan",
		usedTokens: 0,
	} as SessionContext;
}

describe("UiHelpers.renderSessionContext spacing", () => {
	beforeAll(async () => {
		initTheme();
		await Settings.init({ inMemory: true, cwd: "/tmp" });
	});

	afterAll(() => {
		_resetSettingsForTest();
	});

	test("renders classified inventory documents as tables on arrival and on transcript replay", () => {
		const message = inventoryMarkdownMessage(
			[
				"## Health Check · demo",
				"|  |  |\n| --- | --- |\n| Probe | HTTP GET /ready |",
				"### Local Status · example-edge",
				"| Condition | Result | Reports |\n| --- | --- | --- |\n| Validation | Success | 16 |",
			].join("\n\n"),
		);
		const live = baseCtx();
		new UiHelpers(live).addMessageToChat(message);
		const restored = baseCtx();
		const helper = new UiHelpers(restored);
		restored.addMessageToChat = value => helper.addMessageToChat(value);
		helper.renderSessionContext(emptySessionContext([JSON.parse(JSON.stringify(message))]));
		const legacy = baseCtx();
		new UiHelpers(legacy).addMessageToChat({ ...message, details: {} });
		for (const width of [48, 92, 160]) {
			const frame = Bun.stripANSI(live.chatContainer.render(width).join("\n"));
			expect(Bun.stripANSI(restored.chatContainer.render(width).join("\n"))).toBe(frame);
			expect(Bun.stripANSI(legacy.chatContainer.render(width).join("\n"))).toBe(frame);
			expect(frame).toContain("Local Status · example-edge");
			expect(frame).toContain("HTTP GET /ready");
			expect(frame).toMatch(/[│|]\s*Validation\s*[│|]\s*Success\s*[│|]\s*16/);
			expect(frame).not.toContain("###");
			expect(frame).not.toContain("| --- |");
		}
		new UiHelpers(live).addMessageToChat(inventoryMessage("A marker # remains plain text.", {}));
		expect(Bun.stripANSI(live.chatContainer.render(92).join("\n"))).toContain("A marker # remains plain text.");
	});

	test("retains the verified Console title link when reopening Local Status", () => {
		const href = "https://example.console.ves.volterra.io/web/workspaces/demo/namespaces/demo/health_checks";
		const unverified = "https://example.org/health-check";
		const title = "Web App & API Protection › demo › Manage › Load Balancers › Health Checks";
		const message = inventoryMarkdownMessage(
			`## [${title}](<${href}>)\n\n[Unverified link](<${unverified}>)`,
			new Set([href, unverified]),
		);
		for (const value of [message, JSON.parse(JSON.stringify(message))]) {
			const ctx = baseCtx();
			const openLink = vi.fn();
			const viewport = new TranscriptViewport(
				() => "fixture",
				() => "ctrl+o",
				{
					copyOnRelease: false,
					copy: async () => ({ ok: false, error: "fixture" }),
					openLink,
					requestRender() {},
				},
			);
			ctx.chatContainer = viewport;
			new UiHelpers(ctx).addMessageToChat(value);
			const render = () => viewport.paint(viewport.project(viewport.render(100), 20), 0, 100, 20);
			const lines = render();
			const row = lines.findIndex(line => line.includes("Health Checks"));
			const col = visibleWidth(lines[row]!.slice(0, lines[row]!.indexOf("Health Checks")));
			const mouse = (button: number, state: "M" | "m") =>
				viewport.routeMouse(parseSgrMouse(`\x1b[<${button};${col + 1};${row + 1}${state}`)!, row, col);
			mouse(35, "M");
			const hovered = render().join("\n");
			expect(Bun.stripANSI(hovered)).not.toContain(href);
			mouse(0, "M");
			mouse(0, "m");
			expect(openLink).not.toHaveBeenCalled();
			const frame = lines.join("\n");
			expect(frame).toContain(`\x1b]8;;${href}\x07`);
			expect(lines[row]).toContain(consoleLinkForeground());
			expect(Bun.stripANSI(lines[row]!)).toContain(title);
			expect(frame).not.toContain(unverified);
			expect(Bun.stripANSI(frame)).not.toContain(href);
		}
	});

	test("inserts Spacer(1) before a non-Read tool gutter", () => {
		const ctx = baseCtx();
		const helpers = new UiHelpers(ctx);

		const messages: AgentMessage[] = [
			{
				role: "assistant",
				content: [
					{
						type: "toolCall",
						id: "call-bash-1",
						name: "bash",
						arguments: { command: "echo hi" },
					},
				],
				usage: undefined,
				stopReason: null,
			} as unknown as AgentMessage,
		];

		helpers.renderSessionContext(emptySessionContext(messages));

		const children = ctx.chatContainer.children;
		expect(children.length).toBe(2);
		expect(children[0]).toBeInstanceOf(Spacer);
		expect(children[1]).not.toBeInstanceOf(Spacer);
	});

	test("inserts Spacer(1) before each independent read card", () => {
		const ctx = baseCtx();
		const helpers = new UiHelpers(ctx);

		const messages: AgentMessage[] = [
			{
				role: "assistant",
				content: [
					{
						type: "toolCall",
						id: "read-1",
						name: "read",
						arguments: { path: "/tmp/a.txt" },
					},
					{
						type: "toolCall",
						id: "read-2",
						name: "read",
						arguments: { path: "/tmp/b.txt" },
					},
				],
				usage: undefined,
				stopReason: undefined,
			} as unknown as AgentMessage,
			{
				role: "toolResult",
				toolName: "read",
				toolCallId: "read-1",
				content: [{ type: "text", text: "file contents" }],
				isError: false,
			} as unknown as AgentMessage,
			{
				role: "toolResult",
				toolName: "read",
				toolCallId: "read-2",
				content: [{ type: "text", text: "file contents 2" }],
				isError: false,
			} as unknown as AgentMessage,
		];

		helpers.renderSessionContext(emptySessionContext(messages));

		const children = ctx.chatContainer.children;
		const spacers = children.filter(c => c instanceof Spacer);
		expect(spacers.length).toBe(2);
	});

	test("inserts Spacer(1) before a read card on an error-stopped assistant message", () => {
		const ctx = baseCtx();
		const helpers = new UiHelpers(ctx);

		const messages: AgentMessage[] = [
			{
				role: "assistant",
				content: [
					{
						type: "toolCall",
						id: "read-err",
						name: "read",
						arguments: { path: "/tmp/a.txt" },
					},
				],
				usage: undefined,
				stopReason: "error",
				errorMessage: "boom",
			} as unknown as AgentMessage,
		];

		helpers.renderSessionContext(emptySessionContext(messages));

		const children = ctx.chatContainer.children;
		const spacers = children.filter(c => c instanceof Spacer);
		expect(spacers.length).toBeGreaterThanOrEqual(1);
	});
});
