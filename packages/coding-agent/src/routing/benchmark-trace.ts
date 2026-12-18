import { createHash } from "node:crypto";
import { appendFileSync, constants } from "node:fs";
import type { AgentSessionEvent } from "../session/agent-session";

/** Opt-in evidence for the synthetic Herdr benchmark. Keep the trace in its private run directory. */
export function recordRoutingBenchmark(event: Record<string, unknown>): void {
	const file = process.env.XCSH_ROUTING_BENCHMARK_TRACE;
	if (!file) return;
	try {
		appendFileSync(file, `${JSON.stringify({ at: Date.now(), ...event })}\n`, {
			mode: 0o600,
			// The runtime accepts numeric open flags; the appendFileSync declaration only accepts strings.
			flag: (constants.O_WRONLY |
				constants.O_APPEND |
				constants.O_CREAT |
				constants.O_NOFOLLOW) as unknown as string,
		});
	} catch {
		// Benchmark evidence must never change turn execution.
	}
}

export function recordRoutingBenchmarkUi(event: AgentSessionEvent, effort: string | undefined): void {
	if (!process.env.XCSH_ROUTING_BENCHMARK_TRACE) return;
	switch (event.type) {
		case "message_start":
			if (event.message.role === "user" && !event.message.synthetic) {
				const { content } = event.message;
				const prompt = typeof content === "string" ? content : content.find(block => block.type === "text")?.text;
				if (prompt)
					recordRoutingBenchmark({ type: "submitted", digest: createHash("sha256").update(prompt).digest("hex") });
			}
			break;
		case "message_update":
			if (event.message.role === "assistant" && event.assistantMessageEvent.type === "text_delta") {
				const text = event.message.content
					.flatMap(block => (block.type === "text" && block.phase !== "commentary" ? [block.text] : []))
					.join("\n");
				if (text.trim()) recordRoutingBenchmark({ type: "answer", tail: text.slice(-240) });
			}
			break;
		case "message_end":
			if (event.message.role === "assistant") {
				const message = event.message;
				recordRoutingBenchmark({
					type: "round",
					model: `${message.provider}/${message.model}`,
					responseModel: message.responseAttribution?.responseModel,
					api: message.api,
					effort: message.providerThinkingLevel ?? effort,
					ttft: message.ttft,
					duration: message.duration,
					cacheRead: message.usage.cacheRead,
					cacheWrite: message.usage.cacheWrite,
					stop: message.stopReason,
					answer: message.content
						.flatMap(block => (block.type === "text" && block.phase !== "commentary" ? [block.text] : []))
						.join("\n"),
				});
			}
			break;
		case "tool_execution_start":
		case "tool_execution_end":
			recordRoutingBenchmark({ type: event.type, tool: event.toolName, id: event.toolCallId });
			break;
		case "agent_start":
			recordRoutingBenchmark({ type: "progress" });
			break;
		case "agent_end":
			recordRoutingBenchmark({ type: "ready" });
			break;
	}
}
