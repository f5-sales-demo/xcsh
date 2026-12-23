import { ThinkingLevel } from "@f5-sales-demo/pi-agent-core";
import {
	getSupportedReasoningEfforts,
	isAbliterationRoute,
	modelsAreEqual,
	ReasoningEffort,
} from "@f5-sales-demo/pi-ai";
import { formatModelSelectorValue, formatModelString } from "../../config/model-resolver";
import type { AgentSession } from "../../session/agent-session";
import type { ModelSelection } from "../components/model-selector";

function getContextSetting(selection: ModelSelection) {
	if (!selection.contextTier) return undefined;
	if (selection.model.provider === "openai-codex") return "providers.openaiContextTier";
	if (selection.model.provider === "litellm") return "providers.litellmContextTier";
	return undefined;
}

/** Resolve the exact catalog model and detect whether the selection changes anything. */
export function prepareModelSelection(session: AgentSession, selection: ModelSelection, sessionId = session.sessionId) {
	if (session.sessionId !== sessionId || session.isSessionChanging || session.isDisposing) {
		throw new Error("The conversation changed. Reopen the model picker to apply a selection.");
	}
	const model = session.modelRegistry
		.getAll()
		.find(candidate => candidate.provider === selection.model.provider && candidate.id === selection.model.id);
	if (!model) return undefined;
	const abliteration = isAbliterationRoute(model.provider);
	if (abliteration) {
		const level = selection.thinkingLevel;
		const effort = level === ThinkingLevel.Off ? ReasoningEffort.None : (level as ReasoningEffort);
		if (
			selection.selector !== formatModelString(model) ||
			model.visibility === "hide" ||
			!session.modelRegistry.getProviderAccessState(model.provider).selectable ||
			!session.modelRegistry.getAvailable().some(candidate => modelsAreEqual(candidate, model)) ||
			(level !== ThinkingLevel.Inherit && !getSupportedReasoningEfforts(model).includes(effort))
		)
			return undefined;
	}
	const target = { ...selection, model };
	const role = selection.scope === "default" ? "default" : selection.role;
	if (selection.scope === "role" && !role) return undefined;
	const selectedModel = formatModelSelectorValue(selection.selector, selection.thinkingLevel);
	const contextSetting = getContextSetting(target);
	const changesContext = !!contextSetting && session.settings.get(contextSetting) !== selection.contextTier;
	const changesRole = selection.scope !== "conversation" && session.settings.getModelRoles()[role!] !== selectedModel;
	if (selection.scope === "role") return { target, hasChanges: changesContext || changesRole };

	const selector = `${model.provider}/${model.id}`;
	const currentModel = session.model
		? formatModelSelectorValue(
				`${session.model.provider}/${session.model.id}`,
				session.thinkingLevel ?? selection.thinkingLevel,
			)
		: undefined;
	const savedThinkingDisplay = session.settings.get("anthropic.thinkingDisplay");
	const changesThinkingDisplay =
		!!selection.thinkingDisplay &&
		((session.agent.anthropicControls.thinkingDisplay ?? savedThinkingDisplay) !== selection.thinkingDisplay ||
			(selection.scope === "default" && savedThinkingDisplay !== selection.thinkingDisplay));

	return {
		target,
		hasChanges:
			session.hasPendingModelSelection ||
			changesContext ||
			changesRole ||
			changesThinkingDisplay ||
			currentModel !== selectedModel ||
			(selection.scope === "default" &&
				session.settings.inspectScopes("routing.defaultModelFamily").userValue !== "none") ||
			session.getRoutingState().manualPin !== selector,
	};
}

/** Commit a picker selection only after persistence succeeds. */
export async function applyModelSelection(
	session: AgentSession,
	selection: ModelSelection,
	isSelectedSession: () => boolean = () => true,
	onDeferredError?: (error: unknown) => void,
	onApplied?: () => void,
): Promise<"applied" | "pending"> {
	const sessionId = session.sessionId;
	const isCurrent = () =>
		isSelectedSession() && session.sessionId === sessionId && !session.isSessionChanging && !session.isDisposing;
	const assertCurrent = () => {
		if (!isCurrent()) throw new Error("The conversation changed. Reopen the model picker to apply a selection.");
	};
	assertCurrent();
	const apply = async () => {
		assertCurrent();
		await commitModelSelection(session, selection, isCurrent, assertCurrent);
	};
	if (selection.scope !== "role") {
		return session.scheduleModelSelection(apply, onDeferredError, () => {
			if (isCurrent()) onApplied?.();
		});
	}
	await apply();
	onApplied?.();
	return "applied";
}

async function commitModelSelection(
	session: AgentSession,
	selection: ModelSelection,
	isCurrent: () => boolean,
	assertCurrent: () => void,
): Promise<void> {
	const { model, thinkingLevel, selector, scope } = selection;
	const previousModel = session.model;
	const previousThinking = session.thinkingLevel;
	const previousAnthropicControls = structuredClone(session.agent.anthropicControls);
	const previousThinkingDisplay = session.settings.get("anthropic.thinkingDisplay");
	const previousRoles = { ...session.settings.get("modelRoles") };
	const contextSetting = getContextSetting(selection);
	const previousContextTier = contextSetting ? session.settings.get(contextSetting) : undefined;
	const previousRouting = session.getRoutingState();
	let switched = false;
	const role = scope === "default" ? "default" : selection.role;
	if (scope === "role" && !role) throw new Error("A role is required");
	// Validate the exact transport before changing saved assignments or conversation state.
	if (!(await session.modelRegistry.getApiKey(model, session.sessionId))) {
		throw new Error(`No API key for ${selector}`);
	}
	assertCurrent();
	const previousFamily = session.settings.inspectScopes("routing.defaultModelFamily").userValue;
	if (
		scope === "default" &&
		selection.reviewedDefaultFamily !== undefined &&
		selection.reviewedDefaultFamily !== previousFamily
	) {
		throw new Error("The saved family changed. Go back and review the default again.");
	}
	try {
		if (scope !== "conversation" || contextSetting) {
			if (scope === "default" && selection.thinkingDisplay)
				session.settings.set("anthropic.thinkingDisplay", selection.thinkingDisplay);
			if (scope !== "conversation")
				session.settings.setModelRole(role!, formatModelSelectorValue(selector, thinkingLevel));
			if (contextSetting) session.settings.set(contextSetting, selection.contextTier!);
			await session.settings.flush({ throwOnError: true });
			assertCurrent();
		}
		if (contextSetting) {
			if (model.provider === "openai-codex") session.modelRegistry.setOpenAIContextTier(selection.contextTier!);
			else session.modelRegistry.setLiteLLMContextTier(selection.contextTier!);
		}
		if (scope !== "role") {
			switched = true;
			await session.setModelTemporary(model, thinkingLevel);
			assertCurrent();
			if (selection.thinkingDisplay)
				session.setAnthropicControls({
					...session.agent.anthropicControls,
					thinkingDisplay: selection.thinkingDisplay,
				});
			session.routingCoordinator.getStateMachine().setManualPin(`${model.provider}/${model.id}`);
			session.sessionManager.appendCustomEntry("routing_event", {
				type: "routing_skipped",
				epochId: `selection-${Date.now()}`,
				reasons: ["user_model_pin"],
				state: session.getRoutingState(),
			});
			// A model choice is user-requested durable session state. Do
			// not leave it behind the ordinary first-assistant-message lazy-write
			// boundary: the user may exit immediately after making the selection.
			await session.sessionManager.ensureOnDisk();
			assertCurrent();
			await session.sessionManager.flush();
			assertCurrent();
		}
	} catch (error) {
		if (scope !== "conversation" || contextSetting) {
			if (scope === "default" && selection.thinkingDisplay)
				session.settings.set("anthropic.thinkingDisplay", previousThinkingDisplay);
			session.settings.set("modelRoles", previousRoles);
			if (scope === "default") session.settings.set("routing.defaultModelFamily", previousFamily);
			if (contextSetting) session.settings.set(contextSetting, previousContextTier!);
			await session.settings.flush({ throwOnError: true }).catch(() => {});
		}
		if (contextSetting) {
			if (model.provider === "openai-codex") session.modelRegistry.setOpenAIContextTier(previousContextTier!);
			else session.modelRegistry.setLiteLLMContextTier(previousContextTier!);
		}
		if (!isCurrent()) throw error;
		if (switched && previousModel) await session.setModelTemporary(previousModel, previousThinking);
		if (!isCurrent()) throw error;
		if (switched && selection.thinkingDisplay) session.setAnthropicControls(previousAnthropicControls);
		session.restoreRoutingState(previousRouting);
		if (switched) {
			session.sessionManager.appendCustomEntry("routing_event", {
				type: "routing_skipped",
				epochId: `selection-rollback-${Date.now()}`,
				reasons: ["user_model_pin"],
				state: previousRouting,
			});
			await session.sessionManager.ensureOnDisk().catch(() => {});
			await session.sessionManager.flush().catch(() => {});
		}
		throw error;
	}
}
