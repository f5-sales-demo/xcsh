import type { AgentToolResult } from "./types";

/** A failed execution whose structured result must survive the tool/agent boundary. */
export class AgentToolError<T = unknown> extends Error {
	constructor(
		message: string,
		readonly result: AgentToolResult<T>,
	) {
		super(message);
		this.name = "AgentToolError";
	}
}

/** Recognized initiators carried by the agent's abort signal. */
export type AgentAbortSource = "user_interrupt" | "steering";

export class AgentAbortError extends DOMException {
	constructor(readonly source: AgentAbortSource) {
		super("The operation was aborted.", "AbortError");
	}
}
