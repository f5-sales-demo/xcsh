import { expect, test } from "bun:test";
import { type AssistantMessage, getBundledModel } from "@f5-sales-demo/pi-ai";
import {
	convertMessages as convertChatMessages,
	detectCompat,
} from "@f5-sales-demo/pi-ai/providers/openai-completions";
import { buildParams } from "@f5-sales-demo/pi-ai/providers/openai-responses";
import { bindOpenAICompaction } from "@f5-sales-demo/pi-ai/utils";
import { convertToLlm } from "../src/session/messages";
import { SessionManager } from "../src/session/session-manager";

test("legacy OpenAI compaction retains portable history and drops unbound native history", () => {
	const manager = SessionManager.inMemory();
	manager.appendMessage({ role: "user", content: "summarized", timestamp: 1 });
	const kept = manager.appendMessage({ role: "user", content: "retained fact", timestamp: 2 });
	manager.appendCompaction("portable summary", undefined, kept, 2000, {}, false, {
		openaiRemoteCompaction: {
			provider: "openai-codex",
			replacementHistory: [{ type: "compaction", encrypted_content: "other-account" }],
		},
	});
	const messages = manager.buildSessionContext().messages;
	expect(messages.map(message => message.role)).toEqual(["compactionSummary", "user"]);
	expect(messages[0]).toMatchObject({ summary: "portable summary", providerPayload: undefined });
	expect(messages[1]).toMatchObject({ content: "retained fact" });
});

test("replays the native prefix on the bound Responses route and keeps the portable tail on every route", () => {
	const bundled = getBundledModel("openai", "gpt-5.1")!;
	const model = { ...bundled, api: "openai-responses" as const };
	const chat = { ...model, api: "openai-completions" as const, compat: undefined };
	const apiKey = "synthetic-credential";
	const assistant: AssistantMessage = {
		role: "assistant",
		api: model.api,
		provider: model.provider,
		model: model.id,
		timestamp: 3,
		stopReason: "toolUse",
		content: [{ type: "toolCall", id: "call_fixture|fc_fixture", name: "lookup", arguments: {} }],
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
	};
	const manager = SessionManager.inMemory();
	manager.appendMessage({ role: "user", content: "summarized", timestamp: 1 });
	const kept = manager.appendMessage({ role: "user", content: "RETAINED-USER", timestamp: 2 });
	manager.appendMessage(assistant);
	manager.appendMessage({
		role: "toolResult",
		toolName: "lookup",
		toolCallId: "call_fixture|fc_fixture",
		content: [{ type: "text", text: "RETAINED-RESULT" }],
		isError: false,
		timestamp: 4,
	});
	manager.appendCompaction("PORTABLE-SUMMARY", undefined, kept, 2000, {}, false, {
		openaiRemoteCompaction: {
			provider: model.provider,
			binding: bindOpenAICompaction(model, apiKey),
			replacementHistory: [{ type: "compaction", encrypted_content: "BOUND-PREFIX" }],
		},
	});
	const context = { messages: convertToLlm(manager.buildSessionContext().messages) };
	const packets = [
		buildParams(model, context, { apiKey }, undefined).params.input,
		buildParams(model, context, { apiKey: "different-credential" }, undefined).params.input,
		buildParams({ ...model, id: "another-model" }, context, { apiKey }, undefined).params.input,
		convertChatMessages(chat, context, detectCompat(chat)),
	].map(packet => JSON.stringify(packet));
	expect(packets[0]).toContain("BOUND-PREFIX");
	expect(packets[0]).not.toContain("PORTABLE-SUMMARY");
	for (const packet of packets.slice(1)) {
		expect(packet).toContain("PORTABLE-SUMMARY");
		expect(packet).not.toContain("BOUND-PREFIX");
	}
	for (const packet of packets) {
		expect(packet.match(/RETAINED-USER/g)).toHaveLength(1);
		expect(packet.match(/RETAINED-RESULT/g)).toHaveLength(1);
	}
});
