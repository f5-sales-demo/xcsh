import { ThinkingLevel } from "@f5-sales-demo/pi-agent-core";
import {
	getSupportedReasoningEfforts,
	isAbliterationRoute,
	modelsAreEqual,
	ReasoningEffort,
} from "@f5-sales-demo/pi-ai";
import { formatModelSelectorValue, formatModelString } from "../../config/model-resolver";
import type { AgentSession } from "../../session/agent-session";
import { type ModelSelection, reasoningLabel } from "../components/model-selector";

/** Resolve exact catalog identity and the saved/session effects before review. */
export function prepareModelSelection(session: AgentSession, selection: ModelSelection, sessionId = session.sessionId) {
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
	const summary = `${selection.selector} · ${reasoningLabel(selection.thinkingLevel, model)}`;
	const currentModel = session.model
		? formatModelSelectorValue(
				`${session.model.provider}/${session.model.id}`,
				session.thinkingLevel ?? selection.thinkingLevel,
			)
		: "None";
	const selectedModel = formatModelSelectorValue(selection.selector, selection.thinkingLevel);
	const role = selection.scope === "default" ? "default" : selection.role;
	const contextSetting =
		selection.contextTier && model.provider === "openai-codex"
			? "providers.openaiContextTier"
			: selection.contextTier && model.provider === "litellm"
				? "providers.litellmContextTier"
				: undefined;
	const routingState = session.getRoutingState();
	const changes: Array<{ field: string; before: string; after: string }> = [];
	if (selection.thinkingDisplay && selection.scope !== "role")
		changes.push({
			field:
				selection.scope === "default" ? "Default Claude thinking display" : "Conversation Claude thinking display",
			before:
				selection.scope === "default"
					? session.settings.get("anthropic.thinkingDisplay")
					: (session.agent.anthropicControls.thinkingDisplay ?? session.settings.get("anthropic.thinkingDisplay")),
			after: selection.thinkingDisplay,
		});
	if (contextSetting) {
		changes.push({
			field: "Provider-wide context tier",
			before: String(session.settings.get(contextSetting)),
			after: selection.contextTier!,
		});
	}
	if (selection.scope !== "conversation") {
		if (!role) return undefined;
		changes.push({
			field: `User role ${role}`,
			before: session.settings.getModelRoles()[role] ?? "Unset",
			after: selectedModel,
		});
	}
	if (selection.scope !== "role") {
		changes.push(
			{ field: "Active model / reasoning", before: currentModel, after: selectedModel },
			{
				field: "Manual routing pin",
				before: routingState.manualPin ?? "None",
				after: `${model.provider}/${model.id}`,
			},
		);
	}
	const scope =
		selection.scope === "conversation"
			? `Session ${sessionId} · active model and routing pin`
			: selection.scope === "default"
				? `User settings · default role; session ${sessionId}`
				: `User settings · role ${role}`;
	const changed = changes.filter(change => change.before !== change.after);
	const assignmentFields = new Map([
		["Active model / reasoning", "This conversation"],
		["Manual routing pin", "Manual routing pin"],
		[`User role ${role}`, selection.scope === "default" ? "Saved default" : `Specialist role ${role}`],
	]);
	const details = [
		summary,
		...changed.map(({ field, before, after }) => {
			const assignment = assignmentFields.get(field);
			if (assignment === undefined) return `${field}: ${before} → ${after}`;
			const previous =
				field === "Active model / reasoning" && modelsAreEqual(session.model, model)
					? `selected model · ${reasoningLabel(session.thinkingLevel ?? selection.thinkingLevel, model)}`
					: before;
			return `${assignment}: ${previous} → selected model`;
		}),
	];
	if (abliteration && changed.length > 0) {
		const assignments = changed.filter(
			change => change.after === selectedModel && change.field !== "Manual routing pin",
		);
		for (const assignment of assignments) assignment.after = summary;
		if (assignments.length === 0) changed.push({ field: "Selected model / reasoning", before: "—", after: summary });
	}

	return {
		review: {
			identity: selection.scope === "conversation" ? `session:${sessionId}:active-model` : `model-role:${role}`,
			scope,
			revision: JSON.stringify({
				model,
				selection: { ...selection, model: undefined },
				changes: changed,
			}),
			changes: changed,
			presentation: { purpose: selection.scope === "role" ? "Applies to future routed work." : "", details },
			consequence:
				selection.scope === "conversation"
					? contextSetting
						? "Switches this conversation, records a manual routing pin, and saves the provider-wide context tier."
						: "Switches this conversation and records a manual routing pin."
					: selection.scope === "default"
						? "Saves the user default role, then switches this conversation and records a manual routing pin."
						: `Saves the ${role} role for future routed work; the active conversation model is unchanged.`,
		},
		target,
	};
}

/** Commit a picker selection only after persistence succeeds. */
export async function applyModelSelection(session: AgentSession, selection: ModelSelection): Promise<void> {
	const { model, thinkingLevel, selector, scope } = selection;
	const previousModel = session.model;
	const previousThinking = session.thinkingLevel;
	const previousAnthropicControls = structuredClone(session.agent.anthropicControls);
	const previousThinkingDisplay = session.settings.get("anthropic.thinkingDisplay");
	const previousRoles = { ...session.settings.get("modelRoles") };
	const contextSetting =
		selection.contextTier && model.provider === "openai-codex"
			? "providers.openaiContextTier"
			: selection.contextTier && model.provider === "litellm"
				? "providers.litellmContextTier"
				: undefined;
	const previousContextTier = contextSetting ? session.settings.get(contextSetting) : undefined;
	const previousRouting = session.getRoutingState();
	let switched = false;
	const role = scope === "default" ? "default" : selection.role;
	if (scope === "role" && !role) throw new Error("A role is required");
	// Validate the exact transport before changing saved assignments or conversation state.
	if (!(await session.modelRegistry.getApiKey(model, session.sessionId))) {
		throw new Error(`No API key for ${selector}`);
	}
	try {
		if (scope !== "conversation" || contextSetting) {
			if (scope === "default" && selection.thinkingDisplay)
				session.settings.set("anthropic.thinkingDisplay", selection.thinkingDisplay);
			if (scope !== "conversation")
				session.settings.setModelRole(role!, formatModelSelectorValue(selector, thinkingLevel));
			if (contextSetting) session.settings.set(contextSetting, selection.contextTier!);
			await session.settings.flush({ throwOnError: true });
		}
		if (contextSetting) {
			if (model.provider === "openai-codex") session.modelRegistry.setOpenAIContextTier(selection.contextTier!);
			else session.modelRegistry.setLiteLLMContextTier(selection.contextTier!);
		}
		if (scope !== "role") {
			switched = true;
			await session.setModelTemporary(model, thinkingLevel);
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
			// A reviewed model choice is user-requested durable session state. Do
			// not leave it behind the ordinary first-assistant-message lazy-write
			// boundary: the user may exit immediately after making the selection.
			await session.sessionManager.ensureOnDisk();
			await session.sessionManager.flush();
		}
	} catch (error) {
		if (scope !== "conversation" || contextSetting) {
			if (scope === "default" && selection.thinkingDisplay)
				session.settings.set("anthropic.thinkingDisplay", previousThinkingDisplay);
			session.settings.set("modelRoles", previousRoles);
			if (contextSetting) session.settings.set(contextSetting, previousContextTier!);
			await session.settings.flush({ throwOnError: true }).catch(() => {});
		}
		if (contextSetting) {
			if (model.provider === "openai-codex") session.modelRegistry.setOpenAIContextTier(previousContextTier!);
			else session.modelRegistry.setLiteLLMContextTier(previousContextTier!);
		}
		if (switched && previousModel) await session.setModelTemporary(previousModel, previousThinking);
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
