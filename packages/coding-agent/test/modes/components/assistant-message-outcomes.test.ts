import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import type { AssistantMessage } from "@f5-sales-demo/pi-ai";
import { _resetSettingsForTest, Settings, settings } from "../../../src/config/settings";
import { AssistantMessageComponent } from "../../../src/modes/components/assistant-message";
import { getThemeByName, setThemeInstance, theme } from "../../../src/modes/theme/theme";

beforeAll(async () => {
	_resetSettingsForTest();
	await Settings.init({ inMemory: true, cwd: process.cwd() });
	setThemeInstance((await getThemeByName("xcsh-dark"))!);
});
afterAll(() => _resetSettingsForTest());

describe("AssistantMessageComponent outcomes", () => {
	it("shows one image omission notice across streaming updates and resume", () => {
		const message = {
			role: "assistant",
			provider: "abliteration-messages",
			content: [{ type: "text", text: "Finished reply" }],
			stopReason: "stop",
			imageOmissions: { total: 4, currentPrompt: 2 },
		} as AssistantMessage;
		const component = new AssistantMessageComponent();
		const notice = "Abliteration omitted 4 images from this request (2 from the current prompt).";
		for (const [reply, streaming] of [
			[{ ...message, content: [] }, true],
			[message, true],
			[message, false],
			[JSON.parse(JSON.stringify(message)) as AssistantMessage, false],
		] satisfies [AssistantMessage, boolean][]) {
			component.updateContent(reply, streaming);
			const rendered = Bun.stripANSI(component.render(120).join("\n"));
			expect(rendered.split(notice)).toHaveLength(2);
		}
		expect(component.transcriptCopyText).toBe("Finished reply");
		component.updateContent({ ...message, imageOmissions: { total: 1, currentPrompt: 0 } });
		expect(Bun.stripANSI(component.render(120).join("\n"))).toContain(
			"Abliteration omitted 1 image from this request. The limit is 12 images per request.",
		);
	});

	it.each([
		["a word", "B", "_RESPONSE_BEGIN"],
		["a sentence", "The quick brown fox", " jumps over the fence."],
		["inline code", "Literal `render", "Probe` complete."],
		["a fenced code block", "Before\n\n```text\nleft", "Right\n```\n\nAfter"],
		["a paragraph boundary", "First paragraph.\n", "\nSecond paragraph."],
	])("joins %s across hidden thinking in streaming, finished and resumed messages", (_case, first, second) => {
		const display = Settings.isolated();
		const message = {
			role: "assistant",
			provider: "abliteration",
			content: [
				{ type: "text", text: first },
				{ type: "thinking", thinking: "retained thinking", thinkingSignature: "signature" },
				{ type: "thinking", thinking: "another retained block" },
				{ type: "text", text: second },
			],
			stopReason: "stop",
		} as AssistantMessage;
		const original = structuredClone(message);
		const joined: AssistantMessage = { ...message, content: [{ type: "text", text: first + second }] };
		const component = new AssistantMessageComponent(undefined, display);
		const control = new AssistantMessageComponent(undefined, display);

		component.updateContent({ ...message, content: message.content.slice(0, -1) }, true);
		expect(Bun.stripANSI(component.render(80).join("\n"))).toContain("Thinking...");

		component.updateContent(message, true);
		control.updateContent(joined, true);
		expect(component.render(80)).toEqual(control.render(80));

		component.updateContent(message);
		control.updateContent(joined);
		expect(component.render(80)).toEqual(control.render(80));
		expect(component.transcriptCopyText).toBe(first + second);
		const resumed = new AssistantMessageComponent(JSON.parse(JSON.stringify(message)), display);
		expect(resumed.render(80)).toEqual(control.render(80));
		expect(message).toEqual(original);
	});

	it("keeps displayed thinking in order when the preference changes", () => {
		const display = Settings.isolated();
		const message = {
			role: "assistant",
			provider: "abliteration",
			content: [
				{ type: "text", text: "left" },
				{ type: "thinking", thinking: "retained thinking" },
				{ type: "text", text: "Right" },
			],
			stopReason: "stop",
		} as AssistantMessage;
		const component = new AssistantMessageComponent(message, display);
		const lines = () =>
			component
				.render(80)
				.map(line => Bun.stripANSI(line).trim())
				.filter(Boolean);

		expect(lines()).toEqual(["leftRight"]);
		display.set("display.abliterationThinkingBlocks", "show");
		component.invalidate();
		expect(lines()).toEqual(["left", "retained thinking", "Right"]);
	});

	it("preserves tool, text phase, and separate text block boundaries", () => {
		const display = Settings.isolated();
		const message = {
			role: "assistant",
			provider: "abliteration",
			content: [
				{ type: "text", text: "Preparing", phase: "commentary" },
				{ type: "thinking", thinking: "hidden after commentary" },
				{ type: "text", text: "Read next", phase: "final_answer" },
				{ type: "thinking", thinking: "hidden before tool" },
				{ type: "toolCall", id: "call_fixture", name: "read", arguments: { path: "fixture.txt" } },
				{ type: "thinking", thinking: "hidden after tool" },
				{ type: "text", text: "Result" },
				{ type: "text", text: "Summary" },
			],
			stopReason: "toolUse",
		} as AssistantMessage;
		const component = new AssistantMessageComponent(message, display);
		const lines = component
			.render(80)
			.map(line => Bun.stripANSI(line).trim())
			.filter(Boolean);
		expect(lines).toEqual(["Preparing", "Read next", "Result", "Summary"]);
		expect(component.transcriptCopyText).toBe("Preparing\nRead next\nResult\nSummary");
	});

	it("shows a single live indicator and hides completed Abliteration thinking by default", () => {
		const message = {
			role: "assistant",
			provider: "abliteration",
			content: [
				{ type: "thinking", thinking: "first trace" },
				{ type: "thinking", thinking: "second trace" },
			],
			stopReason: "stop",
		} as AssistantMessage;
		const component = new AssistantMessageComponent(undefined, settings);
		component.updateContent(message, true);
		const streaming = Bun.stripANSI(component.render(80).join("\n"));
		expect(streaming.match(/Thinking\.\.\./g)).toHaveLength(1);
		expect(streaming).not.toContain("trace");

		const answer = { ...message, content: [...message.content, { type: "text" as const, text: "finished reply" }] };
		const snapshot = structuredClone(answer);
		component.updateContent(answer, true);
		const visibleAnswer = Bun.stripANSI(component.render(80).join("\n"));
		expect(visibleAnswer).toContain("finished reply");
		expect(visibleAnswer).not.toContain("Thinking...");
		component.updateContent(answer);
		expect(Bun.stripANSI(component.render(80).join("\n"))).toBe(visibleAnswer);
		expect(answer).toEqual(snapshot);
		expect(new AssistantMessageComponent(message, settings).render(80)).toEqual([]);
	});

	it("applies profile overrides per message when a mixed transcript is resumed", () => {
		const message = {
			role: "assistant",
			provider: "abliteration-responses",
			content: [{ type: "thinking", thinking: "retained trace" }],
			stopReason: "toolUse",
		} as AssistantMessage;
		const resumed = [
			new AssistantMessageComponent(message, settings),
			new AssistantMessageComponent({ ...message, provider: "openai-codex" }, settings),
			new AssistantMessageComponent({ ...message, provider: "abliteration-messages" }, settings),
		];
		const visible = () =>
			resumed.map(component => {
				component.invalidate();
				return Bun.stripANSI(component.render(80).join("\n")).includes("retained trace");
			});
		try {
			settings.set("hideThinkingBlock", false);
			expect(visible()).toEqual([false, true, false]);
			settings.set("display.abliterationThinkingBlocks", "follow-profile");
			expect(visible()).toEqual([true, true, true]);
			settings.set("hideThinkingBlock", true);
			expect(visible()).toEqual([false, false, false]);
			settings.set("display.abliterationThinkingBlocks", "show");
			expect(visible()).toEqual([true, false, true]);
		} finally {
			settings.set("hideThinkingBlock", true);
			settings.set("display.abliterationThinkingBlocks", "hide");
		}
	});

	it("renders one recovery error while retaining complete diagnostics in the message", () => {
		const message = {
			role: "assistant",
			content: [],
			stopReason: "error",
			recoveryId: "sampling",
			errorMessage: "503 Provider unavailable\nProvider unavailable (type=server_error)",
		} as unknown as AssistantMessage;
		const rendered = Bun.stripANSI(new AssistantMessageComponent(message).render(80).join("\n"));
		expect(rendered.match(/Provider unavailable/g)).toHaveLength(1);
		expect(message.errorMessage).toContain("type=server_error");
	});
	it("renders intentional interruption as a warning rather than a failure", () => {
		const message = {
			role: "assistant",
			content: [],
			stopReason: "aborted",
		} as unknown as AssistantMessage;
		const rendered = new AssistantMessageComponent(message).render(80).join("\n");

		expect(rendered).toContain(theme.fg("warning", "Operation aborted"));
		expect(rendered).not.toContain(theme.fg("error", "Operation aborted"));
	});
});
