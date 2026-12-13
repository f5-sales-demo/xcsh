import type { Settings } from "../../config/settings";
import type { ExtensionContext } from "../extensions/types";
import type { CustomToolContext } from "./types";

/** Adapt the SDK extension context to the legacy custom-tool callback. */
export function createCustomToolContext(ctx: ExtensionContext): CustomToolContext {
	return {
		sessionManager: ctx.sessionManager,
		modelRegistry: ctx.modelRegistry,
		model: ctx.model,
		thinkingLevel: ctx.thinkingLevel,
		settings: ctx.settings as Settings | undefined,
		isIdle: ctx.isIdle,
		hasQueuedMessages: ctx.hasPendingMessages,
		abort: ctx.abort,
	};
}
