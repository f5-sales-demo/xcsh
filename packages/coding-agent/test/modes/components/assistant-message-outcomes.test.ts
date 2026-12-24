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
