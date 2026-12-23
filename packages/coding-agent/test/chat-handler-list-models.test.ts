/** `list_models` exposes the Office-supported families that this xcsh can resolve. */
import { expect, test } from "bun:test";
import { ChatHandler } from "../src/browser/chat-handler";
import { isListModels } from "../src/browser/chat-protocol";
import type { BridgeServer } from "../src/browser/extension-bridge";
import type { AgentSession } from "../src/session/agent-session";

function harness(available: Array<{ label: string; id: string }>, current = available[0]?.id) {
	const sent: Record<string, unknown>[] = [];
	let onMsg: (m: Record<string, unknown>) => void = () => {};
	const server = {
		serveKind: "office",
		clientHost: "excel",
		send: (payload: unknown) => sent.push(payload as Record<string, unknown>),
		onMessage: (cb: (m: Record<string, unknown>) => void) => {
			onMsg = cb;
		},
		onDisconnected: () => {},
	} as unknown as BridgeServer;
	const session = {
		isStreaming: false,
		modelFamily: current,
		getAvailableModelFamilies: () => available,
		skills: [],
		slashCommands: [],
		agent: { replaceMessages() {}, abort() {} },
		subscribe: () => () => {},
		prompt: async () => {},
	} as unknown as AgentSession;
	return { sent, server, session, fire: (message: Record<string, unknown>) => onMsg(message) };
}

test("isListModels accepts only list_models", () => {
	expect(isListModels({ type: "list_models" })).toBe(true);
	expect(isListModels({ type: "list_skills" })).toBe(false);
});

test("list_models reports the active family and available family choices", () => {
	const available = [
		{ id: "litellm/openai", label: "OpenAI · LiteLLM" },
		{ id: "litellm/anthropic", label: "Anthropic · LiteLLM" },
	];
	const h = harness(available, "litellm/anthropic");
	new ChatHandler(h.server, h.session).attach();
	h.fire({ type: "list_models" });
	expect(h.sent).toContainEqual({ type: "models", current: "litellm/anthropic", models: available });
});
