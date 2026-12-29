import { createHash } from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { ThinkingLevel } from "@f5-sales-demo/pi-agent-core";
import {
	abliterationError,
	getOpenAICodexLoginMethods,
	loginLiteLLM,
	type OAuthAuthInfo,
	type OAuthPrompt,
	type OAuthProvider,
} from "@f5-sales-demo/pi-ai";
import { readConfiguredGcloudProject } from "@f5-sales-demo/pi-ai/providers/google-vertex";
import type { Component } from "@f5-sales-demo/pi-tui";
import { Spacer, Text } from "@f5-sales-demo/pi-tui";
import { getAgentDir, getProjectDir } from "@f5-sales-demo/pi-utils";
import {
	generateModelsYml,
	hasLiteLLMConnection,
	hasLiteLLMEnv,
	probeLiteLLMConnection,
	readLiteLLMConfig,
	removeLiteLLMConnection,
	updateLiteLLMConnection,
} from "../../config/auto-config";
import { settings } from "../../config/settings";
import { DebugSelectorComponent } from "../../debug";
import { disableProvider, enableProvider } from "../../discovery";
import type { UserPromptKind } from "../../extensibility/extensions/types";
import {
	getAvailableThemes,
	previewTheme,
	setColorBlindMode,
	setSymbolPreset,
	setTheme,
	theme,
} from "../../modes/theme/theme";
import type { InteractiveModeContext } from "../../modes/types";
import {
	completeFamilyReview,
	inspectModelFamilyPicker,
	listModelFamilyProviders,
	MODEL_FAMILIES,
	MODEL_FAMILY_PROVIDERS,
	type ModelFamilyId,
	type ModelFamilyReview,
	modelFamilyProvider,
	reviewModelFamily,
} from "../../routing/model-families";
import { ModelFamilyReviewError } from "../../routing/model-family-registry";
import { VERTEX_FAMILY_PROVIDER } from "../../routing/vertex-family-access";
import { type SessionInfo, SessionManager } from "../../session/session-manager";
import { FileSessionStorage } from "../../session/session-storage";
import { setPreferredImageProvider } from "../../tools";
import { applyHyperlinkSetting, safeRecoveryUrl } from "../../tui/hyperlink";
import { copyToClipboardWithDelivery } from "../../utils/clipboard";
import { setSessionTerminalTitle } from "../../utils/title-generator";
import { AgentDashboard } from "../components/agent-dashboard";
import { presentAuthLink, presentDeviceCode } from "../components/auth-link-presenter";
import { CopySelectorComponent } from "../components/copy-selector";
import { ExtensionDashboard } from "../components/extensions";
import { GutterBlock } from "../components/gutter-block";
import { HistorySearchComponent } from "../components/history-search";
import { createLoginPromptInput } from "../components/login-prompt-input";
import { type FamilyPickerPosition, ModelFamilySelectorComponent } from "../components/model-family-selector";
import { PluginDashboard } from "../components/plugins";
import { ActionInterruptedError, runReviewedAction } from "../components/reviewed-action-dialog";
import { ConnectionChoiceComponent, ConnectionInputComponent } from "../components/selector-frame";
import { SessionObserverOverlayComponent } from "../components/session-observer-overlay";
import { SessionSelectorComponent } from "../components/session-selector";
import { SettingsSelectorComponent } from "../components/settings-selector";
import { getPreset } from "../components/status-line/presets";
import { ToolExecutionComponent } from "../components/tool-execution";
import { TreeSelectorComponent } from "../components/tree-selector";
import { UserMessageSelectorComponent } from "../components/user-message-selector";
import type { SessionObserverRegistry } from "../session-observer-registry";
import { reviewClipboardAction } from "../utils/clipboard-action";
import { buildCopyTargets } from "../utils/copy-targets";
import { dashboardPluginReadiness, runDashboardPluginSetup } from "./dashboard-plugin-setup";
import { type LoginRecoveryAction, runProviderConnectionFlow } from "./provider-connection-flow";
import { getProviderDisplayName } from "./provider-presentation";

class LoginPromptCancelled extends Error {}

interface ModelSetupChoice {
	label: string;
	description?: string;
	select?: () => void;
}

interface ModelSetupNavigation {
	current: () => boolean;
	finish: () => void;
}

const providerConnectionDescriptions: Record<string, string> = {
	litellm: "Connect a gateway for OpenAI Responses and Anthropic Messages.",
	"openai-codex": "Sign in with a ChatGPT Plus or Pro subscription.",
	abliteration: "Connect using an Abliteration project API key.",
	[VERTEX_FAMILY_PROVIDER]: "Sign in with Google and confirm a Vertex AI project.",
};

export class SelectorController {
	#pendingSessionDeletes = new Map<
		string,
		{ id: string; path: string; cwd: string; name: string; artifactPath: string }
	>();
	#resumingSession = false;
	#pendingResume:
		| {
				manager: InteractiveModeContext["sessionManager"];
				target: SessionInfo;
		  }
		| undefined;
	#pendingTreeLabels = new Map<string, string | undefined>();
	#pendingBranch:
		| {
				manager: InteractiveModeContext["sessionManager"];
				entryId: string;
				preview: ReturnType<InteractiveModeContext["sessionManager"]["previewBranchedSession"]>;
		  }
		| undefined;
	constructor(private ctx: InteractiveModeContext) {}

	#launchHttpUrl(url: string): Promise<{ ok: true } | { ok: false; error: string }> {
		if (typeof this.ctx.openHttpUrl === "function") return this.ctx.openHttpUrl(url);
		this.ctx.openInBrowser(url);
		return Promise.resolve({ ok: true });
	}

	#emitPromptSignal(type: "user_prompt_start" | "user_prompt_end", kind: UserPromptKind): void {
		this.ctx.session.extensionRunner?.emit({ type, kind }).catch(() => {});
	}

	#beginPromptSignal(kind: UserPromptKind): () => void {
		let open = true;
		this.#emitPromptSignal("user_prompt_start", kind);
		return () => {
			if (!open) return;
			open = false;
			this.#emitPromptSignal("user_prompt_end", kind);
		};
	}

	/**
	 * Shows a selector component in place of the editor.
	 * @param create Factory that receives a `done` callback and returns the component and focus target
	 */
	showSelector(
		create: (done: () => void) => { component: Component; focus: Component },
		promptKind?: UserPromptKind,
	): void {
		let endPrompt: (() => void) | undefined;
		const done = () => {
			this.ctx.editorContainer.clear();
			this.ctx.editorContainer.addChild(this.ctx.editor);
			this.ctx.ui.setFocus(this.ctx.editor);
			endPrompt?.();
			this.ctx.ui.requestRender();
		};
		const { component, focus } = create(done);
		this.ctx.editorContainer.clear();
		this.ctx.editorContainer.addChild(component);
		this.ctx.ui.setFocus(focus);
		this.ctx.ui.requestRender();
		if (promptKind) endPrompt = this.#beginPromptSignal(promptKind);
	}

	showSettingsSelector(): void {
		getAvailableThemes().then(availableThemes => {
			this.showSelector(done => {
				const selector = new SettingsSelectorComponent(
					{
						availableThinkingLevels: [...this.ctx.session.getAvailableThinkingLevels()],
						thinkingLevel: this.ctx.session.thinkingLevel,
						availableThemes,
						cwd: getProjectDir(),
						settings: this.ctx.settings,
					},
					{
						onChange: (id, value) => this.handleSettingChange(id, value),
						onRequestRender: () => this.ctx.ui.requestRender(),
						onThemePreview: async themeName => {
							const result = await previewTheme(themeName);
							if (result.success) {
								this.ctx.statusLine.invalidate();
								this.ctx.updateEditorTopBorder();
								this.ctx.ui.invalidate();
								this.ctx.ui.requestRender();
							}
						},
						onStatusLinePreview: previewSettings => {
							// Update status line with preview settings
							this.ctx.statusLine.updateSettings({
								preset: settings.get("statusLine.preset"),
								leftSegments: settings.get("statusLine.leftSegments"),
								rightSegments: settings.get("statusLine.rightSegments"),
								separator: settings.get("statusLine.separator"),
								showHookStatus: settings.get("statusLine.showHookStatus"),
								...previewSettings,
							});
							this.ctx.updateEditorTopBorder();
							this.ctx.ui.requestRender();
						},
						getStatusLinePreview: () => {
							// Return the rendered status line for inline preview
							const availableWidth = this.ctx.editor.getTopBorderAvailableWidth(this.ctx.ui.terminal.columns);
							return this.ctx.statusLine.getTopBorder(availableWidth).content;
						},
						onPluginsChanged: () => {
							this.ctx.ui.requestRender();
						},
						onSaved: (count, kind) => {
							this.ctx.session.refreshRecapScheduling();
							const subject =
								kind === "plugin" ? "plugin settings" : kind === "combined" ? "combined settings" : "settings";
							this.ctx.showStatus(`Saved ${count} ${subject} ${count === 1 ? "change" : "changes"}.`);
						},
						onCancel: () => {
							done();
							// Restore status line to saved settings
							this.ctx.statusLine.updateSettings({
								preset: settings.get("statusLine.preset"),
								leftSegments: settings.get("statusLine.leftSegments"),
								rightSegments: settings.get("statusLine.rightSegments"),
								separator: settings.get("statusLine.separator"),
								showHookStatus: settings.get("statusLine.showHookStatus"),
							});
							this.ctx.updateEditorTopBorder();
							this.ctx.ui.requestRender();
						},
					},
				);
				return { component: selector, focus: selector };
			});
		});
	}

	showHistorySearch(): void {
		const historyStorage = this.ctx.historyStorage;
		const scope = this.ctx.editor.historyScope;
		if (!historyStorage || !scope) return;

		this.showSelector(done => {
			const component = new HistorySearchComponent(
				historyStorage,
				scope.cwd,
				prompt => {
					done();
					if (this.ctx.editor.historyScope === scope) this.ctx.editor.setText(prompt);
					this.ctx.ui.requestRender();
				},
				() => {
					done();
					this.ctx.ui.requestRender();
				},
			);
			return { component, focus: component };
		});
	}

	showCopySelector(): void {
		const session = this.ctx.session;
		const manager = session.sessionManager;
		const sessionId = manager.getSessionId();
		const tail = manager.getMessageBranchTail(600);
		const loadAllEntries = () =>
			manager
				.getBranch()
				.filter(
					(entry): entry is import("../../session/session-manager").SessionMessageEntry =>
						entry.type === "message",
				);
		let closed = false;
		let openingLink = false;
		const current = () =>
			!closed &&
			this.ctx.session === session &&
			session.sessionManager === manager &&
			manager.getSessionId() === sessionId;
		let overlay: ReturnType<typeof this.ctx.ui.showOverlay>;
		const selector = new CopySelectorComponent(tail.entries, {
			requestRender: () => this.ctx.ui.requestRender(),
			viewportRows: () => this.ctx.ui.terminal.rows,
			initialHistoryTruncated: tail.truncated,
			loadAllEntries,
			onCancel: () => close(),
			onPick: async (_content, label) => {
				const source = selector.selectedCopySource;
				if (!source) return;
				const result = await reviewClipboardAction(this.ctx, {
					title: "clipboard copy",
					identity: `copy:${sessionId}:${source.targetId}:${source.blockIndex ?? "turn"}`,
					label,
					success: `${label} copied to the local clipboard.`,
					reopen: "Choose the transcript target again to review and retry.",
					current,
					resolveText: () => {
						const target = buildCopyTargets(loadAllEntries()).find(target => target.id === source.targetId);
						if (!target) return undefined;
						if (source.blockIndex !== undefined) return target.blocks[source.blockIndex]?.content;
						return target.content || target.blocks.map(block => block.content).join("\n\n");
					},
				});
				if (result === "copied" || result === "requested") close();
			},
			onOpen: (href, label) => {
				if (openingLink || !current()) return;
				if (!buildCopyTargets(loadAllEntries()).some(target => target.blocks.some(block => block.href === href))) {
					this.ctx.showWarning("The selected link is no longer available.");
					return;
				}
				openingLink = true;
				void this.ctx.openHttpUrl(href).then(result => {
					openingLink = false;
					if (!current()) return;
					close();
					if (result.ok) this.ctx.showStatus(`Opened ${label}.`);
					else this.ctx.showError(`Could not open link: ${result.error}`);
				});
			},
		});
		const close = () => {
			if (closed) return;
			closed = true;
			selector.dispose();
			overlay.hide();
			this.ctx.ui.requestRender();
		};
		if (selector.targetCount === 0 && !selector.canLoadEarlier) {
			this.ctx.showWarning("No transcript content is available to copy.");
			selector.dispose();
			return;
		}
		overlay = this.ctx.ui.showOverlay(selector, { fullscreen: true, mouseTracking: true });
	}

	/**
	 * Show the Extension Control Center dashboard.
	 * Replaces /status with a unified view of all providers and extensions.
	 */
	async showExtensionsDashboard(): Promise<void> {
		const dashboard = await ExtensionDashboard.create(
			getProjectDir(),
			this.ctx.settings,
			() => this.ctx.ui.terminal.rows,
		);
		const overlay = this.ctx.ui.showOverlay(dashboard, {
			fullscreen: true,
			mouseTracking: true,
			anchor: "top-left",
			width: "100%",
			maxHeight: "100%",
			margin: 0,
		});
		dashboard.onClose = () => {
			overlay.hide();
			this.ctx.ui.setFocus(this.ctx.editor);
			this.ctx.ui.requestRender();
		};
		dashboard.onRequestRender = () => this.ctx.ui.requestRender();
		this.ctx.ui.setFocus(dashboard);
		this.ctx.ui.requestRender();
	}

	/**
	 * Show the Agent Control Center dashboard.
	 */
	async showAgentsDashboard(): Promise<void> {
		const dashboard = await AgentDashboard.create(getProjectDir(), this.ctx.settings, this.ctx.ui.terminal.rows, {
			modelRegistry: this.ctx.session.modelRegistry,
			modelFamily: this.ctx.session.modelFamily,
		});
		this.showSelector(done => {
			dashboard.onClose = () => {
				done();
				void this.ctx.refreshSlashCommandState(undefined, { reloadExtensions: true });
				this.ctx.ui.requestRender();
			};
			dashboard.onRequestRender = () => {
				this.ctx.ui.requestRender();
			};
			return { component: dashboard, focus: dashboard };
		});
	}

	async showPluginDashboard(initialTab: "installed" | "all" = "installed"): Promise<void> {
		const dashboard = await PluginDashboard.create(
			getProjectDir(),
			() => this.ctx.ui.terminal?.rows ?? 24,
			initialTab,
			plugin => dashboardPluginReadiness(this.ctx, plugin),
		);
		this.showSelector(done => {
			dashboard.onClose = done;
			dashboard.onReloadContributions = async upgraded => {
				await this.ctx.refreshSlashCommandState(undefined, {
					reloadExtensions: true,
					requiredPluginPath: upgraded?.enabled && !upgraded.shadowedBy ? upgraded.installPath : undefined,
				});
			};
			dashboard.onSetup = async (plugin, signal, progress, probeOnly, contributionsReloaded) => {
				try {
					return await runDashboardPluginSetup(
						this.ctx,
						plugin,
						signal,
						progress,
						undefined,
						probeOnly,
						contributionsReloaded,
					);
				} finally {
					this.ctx.editorContainer.clear();
					this.ctx.editorContainer.addChild(dashboard);
					this.ctx.ui.setFocus(dashboard);
					this.ctx.ui.requestRender();
				}
			};
			dashboard.onRequestRender = () => {
				this.ctx.ui.requestRender();
			};
			return { component: dashboard, focus: dashboard };
		});
	}

	/**
	 * Handle setting changes from the settings selector.
	 * Most settings are saved directly via SettingsManager in the definitions.
	 * This handles side effects and session-specific settings.
	 */
	async handleSettingChange(id: string, value: unknown): Promise<void> {
		// Discovery provider toggles
		if (id.startsWith("discovery.")) {
			const providerId = id.replace("discovery.", "");
			if (value) {
				enableProvider(providerId);
			} else {
				disableProvider(providerId);
			}
			return;
		}

		switch (id) {
			// Session-managed settings (not in SettingsManager)
			case "autoCompact":
				this.ctx.session.setAutoCompactionEnabled(value as boolean);
				this.ctx.statusLine.setAutoCompactEnabled(value as boolean);
				break;
			case "steeringMode":
				this.ctx.session.setSteeringMode(value as "all" | "one-at-a-time");
				break;
			case "followUpMode":
				this.ctx.session.setFollowUpMode(value as "all" | "one-at-a-time");
				break;
			case "interruptMode":
				this.ctx.session.setInterruptMode(value as "immediate" | "wait");
				break;
			case "thinkingLevel":
			case "defaultThinkingLevel":
				this.ctx.session.setThinkingLevel(value as ThinkingLevel, true);
				this.ctx.statusLine.invalidate();
				this.ctx.updateEditorBorderColor();
				break;

			case "clearOnShrink":
				this.ctx.ui.setClearOnShrink(value as boolean);
				break;
			case "tui.hyperlinks":
				applyHyperlinkSetting(value);
				this.ctx.statusLine.invalidate();
				this.ctx.chatContainer.invalidate();
				this.ctx.ui.invalidate();
				this.ctx.ui.requestRender();
				break;
			case "tui.regionalEdgeMapStyle":
				this.ctx.chatContainer.invalidate();
				this.ctx.ui.requestRender();
				break;

			case "autocompleteMaxVisible":
				this.ctx.editor.setAutocompleteMaxVisible(typeof value === "number" ? value : Number(value));
				break;

			// Settings with UI side effects
			case "showImages":
				for (const child of this.ctx.chatContainer.children) {
					const unwrapped = child instanceof GutterBlock ? child.child : child;
					if (unwrapped instanceof ToolExecutionComponent) {
						unwrapped.setShowImages(value as boolean);
					}
				}
				break;
			case "hideThinkingBlock":
			case "display.abliterationThinkingBlocks":
				this.ctx.chatContainer.invalidate();
				this.ctx.ui.requestRender();
				break;
			case "theme": {
				setTheme(value as string, true).then(result => {
					this.ctx.statusLine.invalidate();
					this.ctx.updateEditorTopBorder();
					this.ctx.ui.invalidate();
					if (!result.success) {
						this.ctx.showError(`Failed to load theme "${value}": ${result.error}\nFell back to dark theme.`);
					}
				});
				break;
			}
			case "symbolPreset": {
				setSymbolPreset(value as "unicode" | "nerd" | "ascii").then(() => {
					this.ctx.statusLine.invalidate();
					this.ctx.updateEditorTopBorder();
					this.ctx.ui.invalidate();
				});
				break;
			}
			case "colorBlindMode": {
				setColorBlindMode(value === "true" || value === true).then(() => {
					this.ctx.ui.invalidate();
				});
				break;
			}
			case "temperature": {
				const temp = typeof value === "number" ? value : Number(value);
				this.ctx.session.agent.temperature = temp >= 0 ? temp : undefined;
				break;
			}
			case "topP": {
				const topP = typeof value === "number" ? value : Number(value);
				this.ctx.session.agent.topP = topP >= 0 ? topP : undefined;
				break;
			}
			case "topK": {
				const topK = typeof value === "number" ? value : Number(value);
				this.ctx.session.agent.topK = topK >= 0 ? topK : undefined;
				break;
			}
			case "minP": {
				const minP = typeof value === "number" ? value : Number(value);
				this.ctx.session.agent.minP = minP >= 0 ? minP : undefined;
				break;
			}
			case "presencePenalty": {
				const presencePenalty = typeof value === "number" ? value : Number(value);
				this.ctx.session.agent.presencePenalty = presencePenalty >= 0 ? presencePenalty : undefined;
				break;
			}
			case "repetitionPenalty": {
				const repetitionPenalty = typeof value === "number" ? value : Number(value);
				this.ctx.session.agent.repetitionPenalty = repetitionPenalty >= 0 ? repetitionPenalty : undefined;
				break;
			}
			case "statusLinePreset":
			case "statusLineSeparator":
			case "statusLineShowHooks":
			case "statusLineSegments":
			case "statusLineModelThinking":
			case "statusLinePathAbbreviate":
			case "statusLinePathMaxLength":
			case "statusLinePathStripWorkPrefix":
			case "statusLineGitShowBranch":
			case "statusLineGitShowStaged":
			case "statusLineGitShowUnstaged":
			case "statusLineGitShowUntracked":
			case "statusLineTimeFormat":
			case "statusLineTimeShowSeconds": {
				// When selecting a non-custom preset, sync the preset's separator
				// to the store so #resolveSettings picks it up correctly.
				if (id === "statusLinePreset" && value !== "custom") {
					const presetDef = getPreset(value as Parameters<typeof getPreset>[0]);
					if (presetDef.separator) {
						settings.set("statusLine.separator", presetDef.separator);
					}
				}
				const statusLineSettings = {
					preset: settings.get("statusLine.preset"),
					leftSegments: settings.get("statusLine.leftSegments"),
					rightSegments: settings.get("statusLine.rightSegments"),
					separator: settings.get("statusLine.separator"),
					showHookStatus: settings.get("statusLine.showHookStatus"),
					segmentOptions: settings.get("statusLine.segmentOptions"),
				};
				this.ctx.statusLine.updateSettings(statusLineSettings);
				this.ctx.updateEditorTopBorder();
				this.ctx.ui.requestRender();
				break;
			}

			// Provider settings - update runtime preferences

			case "providers.image":
				if (value === "auto" || value === "gemini" || value === "openrouter") {
					setPreferredImageProvider(value);
				}
				break;
			case "providers.openaiContextTier":
				this.ctx.session.modelRegistry.setOpenAIContextTier(value as "standard" | "codex-max" | "provider-max");
				this.ctx.statusLine.invalidate();
				this.ctx.ui.requestRender();
				break;
			case "providers.litellmContextTier":
				this.ctx.session.modelRegistry.setLiteLLMContextTier(value as "standard" | "codex-max" | "provider-max");
				this.ctx.statusLine.invalidate();
				this.ctx.ui.requestRender();
				break;

			// All other settings are handled by the definitions (get/set on SettingsManager)
			// No additional side effects needed
		}
	}

	#allowedFamilyProviders() {
		const registry = this.ctx.session.modelRegistry;
		const allowed = this.ctx.settings.get("modelProviderAllowlist");
		const disabled = this.ctx.settings.get("disabledProviders");
		return MODEL_FAMILY_PROVIDERS.filter(provider => !disabled.includes(provider.id))
			.map(provider => ({
				...provider,
				families: provider.families.filter(id => {
					const route = modelFamilyProvider(registry, id);
					return (
						(!route || !disabled.includes(route)) &&
						(!allowed.length ||
							allowed.includes(provider.id) ||
							(!!route && allowed.includes(route)) ||
							(id === "litellm/anthropic" && allowed.includes("anthropic")))
					);
				}),
			}))
			.filter(provider => provider.families.length);
	}

	#configuredFamilyProviders() {
		return listModelFamilyProviders(this.ctx.session.modelRegistry, [], this.#allowedFamilyProviders());
	}

	modelSelectorOpen = false;

	async showModelSetup(onFinish: () => void): Promise<void> {
		this.showModelSelector(onFinish);
	}

	showModelSelector(onFinish?: () => void): void {
		if (this.modelSelectorOpen) return;
		this.modelSelectorOpen = true;
		const session = this.ctx.session;
		const sessionId = session.sessionId;
		const navigation: ModelSetupNavigation = {
			current: () => this.ctx.session === session && session.sessionId === sessionId && !session.isDisposing,
			finish: () => {
				this.modelSelectorOpen = false;
				onFinish?.();
			},
		};
		if (session.scopedModels.length || session.getModelPickerStatus().launchScope?.length) {
			this.#showModelFamilies(navigation, undefined, navigation.finish);
			return;
		}
		this.#showModelProviders(navigation);
	}

	#chooseModelProvider(
		title: string,
		purpose: string,
		choices: ModelSetupChoice[],
		back: () => void,
		selected = 0,
	): void {
		this.showSelector(done => {
			const selector = new ConnectionChoiceComponent(
				title,
				purpose,
				choices,
				index => {
					const select = choices[index]?.select;
					if (!select) return;
					done();
					select();
				},
				() => {
					done();
					back();
				},
				() => this.ctx.ui.terminal?.rows ?? 24,
				{ selected, confirm: "select", cancel: "back" },
			);
			return { component: selector, focus: selector };
		}, "select");
	}

	#showModelProviders(navigation: ModelSetupNavigation, selectedProvider?: string): void {
		if (!navigation.current()) return navigation.finish();
		const providers = this.#configuredFamilyProviders();
		if (!providers.length) {
			this.#showAddModelProvider(navigation, navigation.finish);
			return;
		}
		const choices: ModelSetupChoice[] = providers.map(provider => ({
			label: provider.label,
			description: provider.problem ?? providerConnectionDescriptions[provider.id],
			select: () =>
				void this.#selectProviderFamily(navigation, provider.id, () =>
					this.#showModelProviders(navigation, provider.id),
				),
		}));
		choices.push({
			label: "Add Model Provider",
			description: "Connect another provider.",
			select: () => this.#showAddModelProvider(navigation, () => this.#showModelProviders(navigation)),
		});
		const family = this.ctx.session.getModelPickerStatus().family;
		const preferred = selectedProvider ?? (family && MODEL_FAMILIES[family].group.id);
		this.#chooseModelProvider(
			"Model providers",
			"Choose a connected provider or add one.",
			choices,
			navigation.finish,
			Math.max(
				0,
				providers.findIndex(provider => provider.id === preferred),
			),
		);
	}

	#showAddModelProvider(navigation: ModelSetupNavigation, back: () => void): void {
		if (!navigation.current()) return navigation.finish();
		const configured = new Set(this.#configuredFamilyProviders().map(provider => provider.id));
		const choices: ModelSetupChoice[] = [];
		for (const provider of this.#allowedFamilyProviders()) {
			if (configured.has(provider.id)) continue;
			choices.push({
				label: provider.label,
				description: providerConnectionDescriptions[provider.id],
				select: () =>
					void this.#connectModelProvider(
						provider.id,
						navigation,
						() => this.#showAddModelProvider(navigation, back),
						() => this.#showModelProviders(navigation, provider.id),
					),
			});
		}
		choices.push({
			label: "Claude Pro · Unavailable",
			description: "Direct Claude subscription sign-in is unavailable. For Anthropic Messages, connect LiteLLM.",
		});
		this.#chooseModelProvider("Add Model Provider", "Choose a provider to connect.", choices, back);
	}

	async #connectModelProvider(
		provider: string,
		navigation: ModelSetupNavigation,
		onCancelled: () => void,
		onBack: () => void,
		position?: FamilyPickerPosition,
	): Promise<void> {
		const { current, finish } = navigation;
		let connected = false;
		try {
			switch (provider) {
				case "litellm":
					connected = await this.#handleLiteLLMLogin(current);
					break;
				case VERTEX_FAMILY_PROVIDER:
					connected = await this.#handleVertexLogin(current);
					break;
				default:
					connected = await this.#handleOAuthLogin(provider, current);
			}
			if (connected && current() && provider !== VERTEX_FAMILY_PROVIDER) {
				this.ctx.showStatus("Credentials saved. Checking connection…");
				const registry = this.ctx.session.modelRegistry;
				if (provider === "litellm") await registry.refresh("offline");
				const messages = provider === "litellm" ? registry.getLiteLLMAnthropicMessagesRoute() : undefined;
				if (messages && messages.provider !== provider)
					await registry.refreshProviders([provider, messages.provider], "online");
				else await registry.refreshProvider(provider, "online");
			}
		} catch (error) {
			if (current())
				this.ctx.showError(
					`Could not check the provider connection. ${error instanceof Error ? error.message : String(error)}`,
				);
		}
		if (!current()) return finish();
		if (connected) await this.#selectProviderFamily(navigation, provider, onBack, position, true);
		else onCancelled();
	}

	async #selectProviderFamily(
		navigation: ModelSetupNavigation,
		provider: string,
		back: () => void,
		position?: FamilyPickerPosition,
		justConnected = false,
	): Promise<void> {
		const { current, finish } = navigation;
		if (!current()) return finish();
		const { modelRegistry, sessionId } = this.ctx.session;
		const allowed = this.#allowedFamilyProviders().find(group => group.id === provider)?.families ?? [];
		if (!justConnected && provider === VERTEX_FAMILY_PROVIDER) {
			this.#showModelFamilies(navigation, provider, back, position);
			return;
		}
		const families =
			justConnected && allowed.length > 1
				? allowed.filter(id => !inspectModelFamilyPicker(modelRegistry, id, sessionId).recovery)
				: allowed;
		if (families.length !== 1) {
			this.#showModelFamilies(navigation, provider, back, position);
			return;
		}
		const family = families[0]!;
		if (!justConnected && inspectModelFamilyPicker(modelRegistry, family, sessionId).recovery?.kind === "login") {
			const cancelled = () => this.#showModelFamilies(navigation, provider, back, position);
			await this.#connectModelProvider(provider, navigation, cancelled, back, position);
			return;
		}
		let problem: string | undefined;
		try {
			const review = await reviewModelFamily(modelRegistry, sessionId, family, provider !== VERTEX_FAMILY_PROVIDER);
			if (completeFamilyReview(review)) {
				await this.#saveModelFamily(navigation, family, review);
				finish();
				return;
			}
			problem = review.error;
		} catch (error) {
			problem = error instanceof Error ? error.message : String(error);
		}
		this.#showModelFamilies(navigation, provider, back, position, problem);
	}

	async #saveModelFamily(
		navigation: ModelSetupNavigation,
		id: ModelFamilyId,
		review: ModelFamilyReview,
	): Promise<void> {
		const { current } = navigation;
		if (!current()) throw new Error("The conversation changed. Reopen the model picker.");
		const session = this.ctx.session;
		const result = await session.scheduleModelSelection(
			async () => {
				if (!current()) throw new Error("The conversation changed. Reopen the model picker.");
				await session.applyModelFamily(id, review, true);
			},
			error => {
				if (current())
					this.ctx.setHookStatus(
						"model-family",
						`Could not save model family. ${error instanceof Error ? error.message : String(error)}`,
					);
			},
			() => {
				if (!current()) return;
				this.ctx.statusLine.invalidate();
				this.ctx.updateEditorBorderColor();
				this.ctx.setHookStatus("model-family", "Model family saved.");
			},
		);
		if (current() && result === "pending")
			this.ctx.setHookStatus("model-family", "Model family will save after this turn.");
	}

	#showModelFamilies(
		navigation: ModelSetupNavigation,
		provider: string | undefined,
		back: () => void,
		position?: FamilyPickerPosition,
		problem?: string,
	): void {
		const { current, finish } = navigation;
		if (!current()) return finish();
		const session = this.ctx.session;
		const sessionId = session.sessionId;
		this.showSelector(done => {
			const resolvedScope = session.scopedModels.map(({ model }) => `${model.provider}/${model.id}`);
			const launchScope = session.getModelPickerStatus().launchScope;
			const selector = new ModelFamilySelectorComponent(this.ctx.ui, {
				providers: () => this.#allowedFamilyProviders().filter(group => group.id === provider),
				initialProvider: provider,
				position,
				initialMessage: problem,
				scope: resolvedScope.length ? resolvedScope : (launchScope ?? []),
				scopeUnavailable: !resolvedScope.length && !!launchScope?.length,
				getStatus: () => session.getModelPickerStatus(),
				inspect: id => inspectModelFamilyPicker(session.modelRegistry, id, sessionId),
				prepare: id => {
					if (!current()) throw new Error("The conversation changed. Reopen the model picker.");
					return reviewModelFamily(session.modelRegistry, sessionId, id);
				},
				refresh: async id => {
					if (!current()) return;
					if (MODEL_FAMILIES[id].group.id === VERTEX_FAMILY_PROVIDER) {
						await session.modelRegistry.vertexFamilyAccess.check(sessionId, true);
						return;
					}
					const route = modelFamilyProvider(session.modelRegistry, id) ?? MODEL_FAMILIES[id].group.id;
					await session.modelRegistry.refreshProvider(route, "online");
				},
				apply: async (id, review) => {
					await this.#saveModelFamily(navigation, id, review);
					if (current()) done();
					finish();
				},
				onLogin: position => {
					if (!current() || !provider) return;
					done();
					const review = () => this.#showModelFamilies(navigation, provider, back, position);
					void this.#connectModelProvider(provider, navigation, review, back, position);
				},
				onCancel: () => {
					if (!current()) return finish();
					done();
					back();
				},
			});
			return { component: selector, focus: selector };
		}, "select");
	}

	async #promptLoginValue(prompt: OAuthPrompt, current = () => true): Promise<string> {
		const { promise, resolve, reject } = Promise.withResolvers<string>();
		const input = createLoginPromptInput(prompt);
		const closeInput = () => {
			if (!current()) return;
			this.ctx.editorContainer.clear();
			this.ctx.editorContainer.addChild(this.ctx.editor);
			this.ctx.ui.setFocus(this.ctx.editor);
			// The framed prompt can be taller than the normal editor. Force a full
			// redraw so submitted secret fields cannot linger while the connection
			// probe is running.
			this.ctx.ui.requestRender(true);
		};
		input.onSubmit = () => {
			const value = input.getValue();
			closeInput();
			resolve(value);
		};
		input.onEscape = () => {
			closeInput();
			reject(new LoginPromptCancelled());
		};
		this.ctx.editorContainer.clear();
		const frame = new ConnectionInputComponent(
			"Provider connection",
			prompt.message,
			input,
			() => this.ctx.ui.terminal?.rows ?? 24,
		);
		this.ctx.editorContainer.addChild(frame);
		this.ctx.ui.setFocus(frame);
		this.ctx.ui.requestRender();
		const endPrompt = this.#beginPromptSignal("input");
		return promise.finally(endPrompt);
	}

	async #showLoginRecovery(
		request: { stage: string; error: string; canEdit: boolean; title?: string },
		flowLabel = "LiteLLM",
		editLabel = "Edit connection",
	): Promise<LoginRecoveryAction> {
		const options = request.canEdit ? ["Retry", editLabel] : ["Retry"];
		const { promise, resolve } = Promise.withResolvers<LoginRecoveryAction>();
		this.showSelector(done => {
			const selector = new ConnectionChoiceComponent(
				request.title ?? `${flowLabel}: ${request.stage} failed`,
				request.error,
				options.map(label => ({ label })),
				index => {
					const option = options[index];
					done();
					resolve(option === "Retry" ? "retry" : option === editLabel ? "edit" : "cancel");
					this.ctx.ui.requestRender();
				},
				() => {
					done();
					resolve("cancel");
					this.ctx.ui.requestRender();
				},
				() => this.ctx.ui.terminal?.rows ?? 24,
			);
			return { component: selector, focus: selector };
		});
		return promise;
	}

	showUserMessageSelector(): void {
		const userMessages = this.ctx.session.getUserMessagesForBranching();

		if (userMessages.length === 0) {
			this.ctx.showStatus("No messages to branch from");
			return;
		}

		this.showSelector(done => {
			const selector = new UserMessageSelectorComponent(
				userMessages.map(m => ({ id: m.entryId, text: m.text })),
				async entryId => {
					const manager = this.ctx.sessionManager;
					const sourceId = manager.getSessionId();
					const sourceFile = manager.getSessionFile();
					const entry = manager.getEntry(entryId);
					if (entry?.type !== "message" || entry.message.role !== "user") {
						this.ctx.showError("The selected branch point is no longer available.");
						return;
					}
					const selectedText = userMessages.find(message => message.entryId === entryId)?.text ?? "";
					const preview =
						this.#pendingBranch?.entryId === entryId && this.#pendingBranch.manager === manager
							? this.#pendingBranch.preview
							: manager.previewBranchedSession(entry.parentId);
					const read = () => {
						const recovery = Boolean(
							preview &&
								manager.getSessionId() === preview.targetSessionId &&
								manager.getSessionFile() === preview.targetSessionFile,
						);
						if (!recovery && (manager.getSessionId() !== sourceId || manager.getSessionFile() !== sourceFile))
							return undefined;
						const currentEntry = recovery ? entry : manager.getEntry(entryId);
						if (!currentEntry) return undefined;
						return {
							target: { recovery },
							review: {
								identity: `session-branch:${sourceId}:${entryId}`,
								scope: `Conversation branch · ${sourceFile ?? "in-memory session"}`,
								revision: createHash("sha256")
									.update(JSON.stringify([currentEntry, preview, manager.getEntries(), recovery]))
									.digest("hex"),
								changes: [
									{ field: "Branch point", before: manager.getLeafId() ?? "Root", after: entryId },
									{
										field: "Session identity",
										before: sourceId,
										after: preview
											? `${preview.targetSessionId}${recovery ? " (already created)" : ""}`
											: "New in-memory branch",
									},
									{
										field: "Session file",
										before: sourceFile ?? "In-memory",
										after: preview?.targetSessionFile ?? "In-memory",
									},
									{ field: "Editor draft", before: "Current draft", after: "Selected user message" },
								],
								consequence: recovery
									? "Retries only persistence and state restoration for the already-created branch. It does not create another branch."
									: "Creates and switches to a new session containing conversation through the selected point, preserves the source session, and prefills the selected user text for editing. Active asynchronous jobs are cancelled.",
							},
						};
					};
					const proposed = read();
					if (!proposed) {
						this.ctx.showError("The selected branch target changed. Choose it again.");
						return;
					}
					let resultText = selectedText;
					const outcome = await runReviewedAction(
						this.ctx,
						proposed.target.recovery ? "branch recovery" : "conversation branch",
						{
							review: proposed.review,
							resolve: async () => read(),
							execute: async target => {
								if (!target.recovery) {
									this.#pendingBranch = { manager, entryId, preview };
									const result = await this.ctx.session.branch(entryId, preview);
									if (result.cancelled) {
										this.#pendingBranch = undefined;
										throw new Error("Branch was declined by an extension; the source session is unchanged.");
									}
									resultText = result.selectedText;
								} else await this.ctx.session.retryReviewedBranchCompletion(preview);
								await manager.retryPersistence();
								this.#pendingBranch = undefined;
							},
						},
					);
					if (outcome === "succeeded") {
						this.ctx.chatContainer.clear();
						this.ctx.renderInitialMessages();
						this.ctx.editor.setText(resultText);
						done();
						this.ctx.showStatus(`Branched to session ${manager.getSessionId()}.`);
					} else if (outcome === "unresolved")
						this.ctx.showError("Branch completion is unresolved. Select the same branch point to retry it.");
				},
				() => {
					done();
					this.ctx.ui.requestRender();
				},
				() => this.ctx.ui.terminal.rows,
			);
			return { component: selector, focus: selector.getMessageList() };
		});
	}

	showTreeSelector(): void {
		const tree = this.ctx.sessionManager.getTree();
		const realLeafId = this.ctx.sessionManager.getLeafId();

		if (tree.length === 0) {
			this.ctx.showStatus("No entries in session");
			return;
		}

		this.showSelector(done => {
			let navigating = false;
			const selector = new TreeSelectorComponent(
				tree,
				realLeafId,
				this.ctx.ui.terminal.rows,
				async entryId => {
					if (navigating) {
						this.ctx.showWarning("A tree navigation review or operation is already active.");
						return;
					}
					navigating = true;
					try {
						const manager = this.ctx.sessionManager;
						const session = this.ctx.session;
						const sourceSessionId = manager.getSessionId();
						const sourceFile = manager.getSessionFile();
						const sourceLeaf = manager.getLeafId();
						if (entryId === sourceLeaf) {
							this.ctx.showStatus("Already at this point.");
							return;
						}

						let wantsSummary = false;
						let customInstructions: string | undefined;
						while (settings.get("branchSummary.enabled")) {
							const summaryChoice = await this.ctx.showHookSelector("Navigation context", [
								"Navigate without summary",
								"Generate branch summary",
								"Generate summary with custom prompt",
							]);
							if (summaryChoice === undefined) return;
							wantsSummary = summaryChoice !== "Navigate without summary";
							if (summaryChoice === "Generate summary with custom prompt") {
								customInstructions = await this.ctx.showHookEditor("Custom summarization instructions");
								if (customInstructions === undefined) continue;
							}
							break;
						}

						const targetAtReview = manager.getEntry(entryId);
						if (!targetAtReview) throw new Error("The selected tree node is no longer available.");
						const targetLeaf =
							targetAtReview.type === "message" && targetAtReview.message.role === "user"
								? targetAtReview.parentId
								: targetAtReview.type === "custom_message"
									? targetAtReview.parentId
									: entryId;
						const read = () => {
							const recovery = session.hasPendingReviewedTreeNavigation(entryId);
							const target = manager.getEntry(entryId);
							if (
								this.ctx.session !== session ||
								this.ctx.sessionManager !== manager ||
								manager.getSessionId() !== sourceSessionId ||
								manager.getSessionFile() !== sourceFile ||
								!target ||
								(!recovery && manager.getLeafId() !== sourceLeaf)
							)
								return undefined;
							const review = {
								identity: `session-tree:${sourceSessionId}:${entryId}`,
								scope: `Session tree · ${sourceFile ?? "in-memory session"}`,
								revision: createHash("sha256")
									.update(
										JSON.stringify([
											target,
											manager.getEntries(),
											sourceLeaf,
											wantsSummary,
											customInstructions,
											session.model?.provider,
											session.model?.id,
											recovery,
										]),
									)
									.digest("hex"),
								changes: [
									{ field: "Tree position", before: sourceLeaf ?? "Root", after: targetLeaf ?? "Root" },
									{ field: "Selected node", before: "Current leaf", after: entryId },
									{
										field: "Abandoned branch context",
										before: recovery ? "Navigation already applied" : "Retained in session tree",
										after: wantsSummary
											? `Generate with ${session.model?.provider ?? "current provider"}/${session.model?.id ?? "current model"}`
											: "No summary generated",
									},
									{
										field: "Editor draft",
										before: this.ctx.editor.getText().trim() ? "Existing draft retained" : "Empty",
										after:
											target.type === "message" && target.message.role === "user"
												? "Prefill selected user message when editor is empty"
												: "Unchanged",
									},
								],
								consequence: recovery
									? "Retries only persistence and state restoration for the already-applied tree position. It does not regenerate or append another summary."
									: wantsSummary
										? `Generates and persists a branch summary before moving to the exact node. This can consume model tokens and incur cost. Instructions: ${customInstructions?.trim() || "default"}. Ctrl+C requests interruption; Escape only returns through navigation layers.`
										: "Moves the active conversation position within this session without deleting either branch. No summary or remote model work is performed.",
							};
							return { target: { recovery }, review };
						};
						const initial = read();
						if (!initial) throw new Error("The tree navigation proposal changed before review.");
						let result: Awaited<ReturnType<typeof session.navigateTree>> | undefined;
						const outcome = await runReviewedAction(this.ctx, "tree navigation", {
							review: initial.review,
							resolve: async () => read(),
							cancellable: wantsSummary,
							execute: async (_target, signal) => {
								const navigation = await session.navigateTree(entryId, {
									summarize: wantsSummary,
									customInstructions,
									signal,
								});
								result = navigation;
								if (navigation.aborted && signal.aborted)
									throw new ActionInterruptedError("Branch summarization stopped before navigation.");
								if (navigation.cancelled) throw new Error("Tree navigation was declined before mutation.");
								await manager.retryPersistence();
								const expectedLeaf = navigation.summaryEntry?.id ?? targetLeaf;
								if (manager.getLeafId() !== expectedLeaf)
									throw new Error("The active tree position does not match the reviewed destination.");
							},
						});
						if (outcome === "cancelled") return;
						if (outcome === "interrupted") {
							this.ctx.showStatus("Branch summarization interrupted; the original tree position is retained.");
							return;
						}
						if (outcome === "unresolved") {
							this.ctx.showError(
								"Tree navigation remains unresolved. Retry this exact node to finish without duplication.",
							);
							return;
						}
						if (!result) throw new Error("Tree navigation completed without a verified result.");
						this.ctx.chatContainer.clear();
						this.ctx.renderInitialMessages();
						await this.ctx.reloadTodos();
						if (result.editorText && !this.ctx.editor.getText().trim())
							this.ctx.editor.setText(result.editorText);
						done();
						this.ctx.showStatus(`Navigated to tree node ${entryId}.`);
					} catch (error) {
						this.ctx.showError(error instanceof Error ? error.message : String(error));
					} finally {
						navigating = false;
						this.ctx.ui.requestRender();
					}
				},
				() => {
					done();
					this.ctx.ui.requestRender();
				},
				(entryId, label) => this.#reviewTreeLabelChange(entryId, label),
				settings.get("treeFilterMode"),
				() => this.ctx.ui.terminal.rows,
			);
			return { component: selector, focus: selector };
		});
	}

	async #reviewTreeLabelChange(entryId: string, label: string | undefined): Promise<boolean> {
		const manager = this.ctx.sessionManager;
		const sessionId = manager.getSessionId();
		const key = `${sessionId}:${entryId}`;
		const normalized = label?.trim() || undefined;
		if (!manager.getEntry(entryId)) {
			this.ctx.showError("The selected tree node is no longer available.");
			return false;
		}
		if (manager.getLabel(entryId) === normalized && !this.#pendingTreeLabels.has(key)) {
			this.ctx.showStatus("Tree label is unchanged; nothing saved.");
			return true;
		}
		const review = () => {
			const pending = this.#pendingTreeLabels.has(key);
			return {
				identity: `session-node:${sessionId}:${entryId}`,
				scope: `Session tree label · ${manager.getSessionFile() ?? "in-memory session"}`,
				revision: createHash("sha256")
					.update(JSON.stringify([manager.getEntry(entryId), manager.getLabel(entryId), pending]))
					.digest("hex"),
				changes: pending
					? [{ field: "Persistence", before: "Label change unresolved", after: "Save existing label change" }]
					: [
							{
								field: "Label",
								before: manager.getLabel(entryId) ?? "None",
								after: normalized ?? "Removed",
							},
						],
				consequence: pending
					? "Retries only saving the label change already applied to this node. It does not append another change."
					: "Persists a display label for this exact session node. Conversation content, branch identity, and active position remain unchanged.",
			};
		};
		const outcome = await runReviewedAction(this.ctx, "tree label", {
			review: review(),
			resolve: async () =>
				this.ctx.sessionManager === manager && manager.getSessionId() === sessionId && manager.getEntry(entryId)
					? { review: review(), target: manager }
					: undefined,
			execute: async target => {
				if (!this.#pendingTreeLabels.has(key)) {
					target.appendLabelChange(entryId, normalized);
					this.#pendingTreeLabels.set(key, normalized);
				}
				await target.retryPersistence();
				if (target.getLabel(entryId) !== normalized) throw new Error("Tree label changed while saving.");
				this.#pendingTreeLabels.delete(key);
			},
		});
		if (outcome === "succeeded") {
			this.ctx.showStatus(`Saved tree label for node ${entryId}.`);
			this.ctx.ui.requestRender();
			return true;
		}
		if (outcome === "unresolved")
			this.ctx.showError(`Tree label persistence is unresolved for node ${entryId}. Retry the same label.`);
		return false;
	}

	async showSessionSelector(): Promise<void> {
		const manager = this.ctx.sessionManager;
		const cwd = manager.getCwd();
		const sessionDir = manager.getResumeSessionDir();
		const [sessions, allSessions] = await Promise.all([
			sessionDir
				? SessionManager.listForResume(cwd, false, sessionDir)
				: SessionManager.list(cwd, manager.getSessionDir()),
			sessionDir ? SessionManager.listForResume(cwd, true, sessionDir) : SessionManager.listAll(),
		]);
		let hideOverlay = () => {};
		const done = () => {
			hideOverlay();
			this.ctx.ui.setFocus(this.ctx.editor);
			this.ctx.ui.requestRender();
		};
		const selector = new SessionSelectorComponent(
			sessions,
			async sessionPath => {
				const selected = [...sessions, ...allSessions].find(session => session.path === sessionPath);
				done();
				if (selected) await this.handleResumeSession(sessionPath, selected);
			},
			done,
			done,
			async (session: SessionInfo) => {
				const pending = this.#pendingSessionDeletes.get(session.path);
				if (!pending) {
					const current = (await SessionManager.list(session.cwd, path.dirname(session.path))).find(
						candidate => candidate.path === session.path,
					);
					if (!current || current.id !== session.id || current.modified.getTime() !== session.modified.getTime())
						throw new Error("Session changed since review. Close this result and review the refreshed target.");
				}
				const target =
					pending ??
					({
						id: session.id,
						path: session.path,
						cwd: session.cwd,
						name: session.title || session.firstMessage || session.id,
						artifactPath: session.path.slice(0, -6),
					} as const);
				this.#pendingSessionDeletes.set(session.path, target);
				if (!(await this.#detachActiveSessionBeforeDeletion(session.path))) {
					this.#pendingSessionDeletes.delete(session.path);
					return false;
				}
				const storage = new FileSessionStorage();
				try {
					await storage.deleteSessionWithArtifacts(session.path);
					if (await storage.exists(session.path)) throw new Error("Session file still exists after deletion.");
					try {
						await fs.stat(target.artifactPath);
						throw new Error("Session artifacts still exist after deletion.");
					} catch (error) {
						if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
					}
					this.#pendingSessionDeletes.delete(session.path);
					return true;
				} catch (err) {
					throw new Error(`Failed to delete session: ${err instanceof Error ? err.message : String(err)}`, {
						cause: err,
					});
				}
			},
			{
				getTerminalRows: () => this.ctx.ui.terminal.rows,
				allSessions,
				onArchive: (session, archived) => SessionManager.archiveSession(session, archived),
				loadTranscript: session => SessionManager.readResumeTranscript(session),
			},
		);
		selector.setOnRequestRender(() => this.ctx.ui.requestRender());
		const overlay = this.ctx.ui.showOverlay(selector, {
			fullscreen: true,
			anchor: "top-left",
			width: "100%",
			maxHeight: "100%",
			margin: 0,
			mouseTracking: true,
		});
		hideOverlay = () => overlay.hide();
		this.ctx.ui.setFocus(selector);
	}

	#clearTransientSessionUi(): void {
		if (this.ctx.loadingAnimation) {
			this.ctx.loadingAnimation.stop();
			this.ctx.loadingAnimation = undefined;
		}
		this.ctx.statusContainer.clear();
		this.ctx.pendingMessagesContainer.clear();
		this.ctx.compactionQueuedMessages = [];
		this.ctx.streamingComponent = undefined;
		this.ctx.streamingMessage = undefined;
		this.ctx.pendingTools.clear();
	}

	#refreshSessionTerminalTitle(): void {
		const sessionManager = this.ctx.sessionManager as {
			getSessionName?: () => string | undefined;
			getCwd: () => string;
			titleSource?: "auto" | "user" | undefined;
		};
		setSessionTerminalTitle(sessionManager.getSessionName?.(), sessionManager.getCwd(), sessionManager.titleSource);
	}

	async #detachActiveSessionBeforeDeletion(sessionPath: string): Promise<boolean> {
		const currentSessionFile = this.ctx.sessionManager.getSessionFile();
		if (currentSessionFile !== sessionPath) {
			return true;
		}

		const detached = await this.ctx.session.newSession();
		if (!detached) {
			return false;
		}
		await this.ctx.sessionManager.retryPersistence();
		this.#refreshSessionTerminalTitle();

		this.#clearTransientSessionUi();
		this.ctx.statusLine.invalidate();
		this.ctx.statusLine.setSessionStartTime(Date.now());
		this.ctx.updateEditorTopBorder();
		this.ctx.updateEditorBorderColor();
		this.ctx.renderInitialMessages();
		await this.ctx.reloadTodos();
		this.ctx.ui.requestRender();
		return true;
	}

	async handleResumeSession(sessionPath: string, selected?: SessionInfo): Promise<void> {
		if (this.#resumingSession) {
			this.ctx.showStatus("A session resume operation is already active.");
			return;
		}
		this.#resumingSession = true;
		try {
			const manager = this.ctx.sessionManager;
			const session = this.ctx.session;
			const sourceId = manager.getSessionId();
			const sourceFile = manager.getSessionFile();
			const pending = this.#pendingResume;
			const recovery =
				pending?.manager === manager && pending.target.id === sourceId && pending.target.path === sourceFile;
			if (recovery && pending.target.path !== sessionPath)
				throw new Error(
					`Resume for session ${sourceId} is incomplete. Select it again to finish restoring the view.`,
				);
			if (!recovery) this.#pendingResume = undefined;
			const sessionDir = manager.getResumeSessionDir();
			const target =
				(recovery ? pending.target : selected) ??
				(
					await (sessionDir
						? SessionManager.listForResume(manager.getCwd(), true, sessionDir)
						: SessionManager.listAll())
				).find(candidate => candidate.path === sessionPath);
			if (!target || target.path !== sessionPath) throw new Error(`Session is no longer available: ${sessionPath}`);
			if (!recovery) {
				if (sourceId === target.id && sourceFile === target.path) {
					this.ctx.showStatus(`Session ${target.id} is already active.`);
					return;
				}
				if (
					!manager.isPersisted() &&
					manager.hasConversation() &&
					!(await this.ctx.showHookConfirm(
						"Resume a saved session?",
						"The current conversation is in memory. Resuming a saved session will discard it.",
					))
				)
					return;
				const current = (await SessionManager.list(target.cwd, path.dirname(target.path))).find(
					candidate => candidate.path === target.path,
				);
				if (!current || current.id !== target.id || current.fileIdentity !== target.fileIdentity)
					throw new Error("The selected session changed. Open the picker again.");
				await manager.retryPersistence();
				if (
					this.ctx.session !== session ||
					this.ctx.sessionManager !== manager ||
					manager.getSessionId() !== sourceId ||
					manager.getSessionFile() !== sourceFile
				)
					throw new Error("The active session changed before resuming the selected session.");
				try {
					if (!(await session.switchSession(target.path, target))) throw new Error("Session resume was declined.");
				} finally {
					if (manager.getSessionId() === target.id && manager.getSessionFile() === target.path)
						this.#pendingResume = { manager, target };
				}
			}
			if (
				this.ctx.sessionManager !== manager ||
				manager.getSessionId() !== target.id ||
				manager.getSessionFile() !== target.path
			)
				throw new Error("The active session does not match the selected resume target.");
			await this.ctx.restoreStartupContext();
			this.#clearTransientSessionUi();
			this.#refreshSessionTerminalTitle();
			this.ctx.updateEditorBorderColor();
			this.ctx.chatContainer.clear();
			this.ctx.renderInitialMessages();
			await this.ctx.reloadTodos();
			this.#pendingResume = undefined;
			this.ctx.showStatus(`Resumed session ${target.id}.`);
		} catch (error) {
			const reason = error instanceof Error ? error.message : String(error);
			const pending = this.#pendingResume?.target;
			this.ctx.showError(
				pending && pending.path === sessionPath
					? `Session ${pending.id} is active. Select it again to finish restoring the view. ${reason}`
					: reason,
			);
		} finally {
			this.#resumingSession = false;
		}
	}

	async handleSessionDeleteCommand(): Promise<void> {
		const pending = this.#pendingSessionDeletes.values().next().value as
			| { id: string; path: string; cwd: string; name: string; artifactPath: string }
			| undefined;
		const sessionFile = pending?.path ?? this.ctx.sessionManager.getSessionFile();
		if (!sessionFile) {
			this.ctx.showError("No session file to delete (in-memory session)");
			return;
		}

		const storage = new FileSessionStorage();
		const fileExists = await storage.exists(sessionFile);
		if (!fileExists && !pending) {
			this.ctx.showError("Session has not been saved yet");
			return;
		}
		const manager = this.ctx.sessionManager;
		const target =
			pending ??
			({
				id: manager.getSessionId(),
				path: sessionFile,
				cwd: manager.getCwd(),
				name: manager.getSessionName?.() ?? manager.getSessionId(),
				artifactPath: sessionFile.slice(0, -6),
			} as const);
		const statToken = async (targetPath: string) => {
			try {
				const stat = await fs.stat(targetPath);
				return [stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.isDirectory()] as const;
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
				throw error;
			}
		};
		const review = async () => {
			const file = await statToken(target.path);
			const artifacts = await statToken(target.artifactPath);
			if (!file && !this.#pendingSessionDeletes.has(target.path) && !(await storage.exists(target.path)))
				return undefined;
			const isActive = this.ctx.sessionManager.getSessionFile() === target.path;
			return {
				identity: `session:${target.id}`,
				scope: `${this.#pendingSessionDeletes.has(target.path) ? "Deletion recovery" : "Saved session"} · ${target.cwd}`,
				revision: createHash("sha256")
					.update(JSON.stringify([target, file, artifacts, isActive]))
					.digest("hex"),
				changes: [
					{ field: "Session", before: target.name, after: "Permanently deleted" },
					{ field: "File", before: file ? target.path : "Already removed", after: "Removed" },
					{
						field: "Artifacts",
						before: artifacts ? target.artifactPath : "None present",
						after: "Removed",
					},
					...(isActive ? [{ field: "Active session", before: target.id, after: "New saved session" }] : []),
				],
				consequence:
					"Permanently removes the saved conversation and its artifacts. An active session is replaced first.",
				presentation: {
					purpose: target.name,
					details: [
						"Permanently removes the saved conversation and its artifacts.",
						...(isActive ? ["Starts a new saved session before removing the active session."] : []),
						"Retry an unresolved deletion to remove the remaining files.",
						`Session ${target.id}`,
						target.path,
						`Artifacts ${target.artifactPath}`,
					],
				},
			};
		};
		const proposed = await review();
		if (!proposed) {
			this.ctx.showError("The reviewed session is no longer available.");
			return;
		}
		const outcome = await runReviewedAction(this.ctx, pending ? "session deletion recovery" : "session deletion", {
			review: proposed,
			confirmLabel: pending ? "Finish deleting session" : "Delete session",
			resolve: async () => {
				const current = await review();
				return current ? { review: current, target } : undefined;
			},
			execute: async current => {
				this.#pendingSessionDeletes.set(current.path, current);
				if (!(await this.#detachActiveSessionBeforeDeletion(current.path)))
					throw new Error("Session switch was declined; the target was not deleted.");
				await storage.deleteSessionWithArtifacts(current.path);
				if ((await statToken(current.path)) || (await statToken(current.artifactPath)))
					throw new Error("Session cleanup is incomplete.");
				this.#pendingSessionDeletes.delete(current.path);
			},
		});
		if (outcome === "succeeded") {
			this.ctx.showStatus(`Session ${target.id} and its artifacts were deleted.`);
			await this.showSessionSelector();
		} else if (outcome === "unresolved") {
			this.ctx.showError(`Session deletion is unresolved. Run /delete again to retry ${target.path}.`);
		}
	}

	async #handleLiteLLMLogin(current: () => boolean): Promise<boolean> {
		this.ctx.showStatus("Configuring LiteLLM proxy…");
		const modelsPath = path.join(getAgentDir(), "models.yml");
		let defaults = readLiteLLMConfig(modelsPath);

		try {
			const flowResult = await runProviderConnectionFlow({
				collectCredentials: async () => {
					try {
						const credentials = await loginLiteLLM({
							defaults,
							onPrompt: prompt => {
								if (!current()) throw new LoginPromptCancelled();
								return this.#promptLoginValue(prompt, current);
							},
						});
						if (!current()) return null;
						defaults = credentials;
						return credentials;
					} catch (error) {
						if (error instanceof LoginPromptCancelled) return null;
						throw error;
					}
				},
				probe: async credentials => {
					this.ctx.chatContainer.addChild(new Spacer(1));
					this.ctx.chatContainer.addChild(
						new Text(theme.fg("dim", `Connecting to ${credentials.baseUrl}…`), 1, 0),
					);
					this.ctx.ui.requestRender();
					const probe = await probeLiteLLMConnection(credentials.baseUrl, credentials.apiKey);
					if (current() && probe.reachable) {
						this.ctx.chatContainer.addChild(
							new Text(
								theme.fg("success", `${theme.status.success} OK — ${probe.models.length} models listed`),
								1,
								0,
							),
						);
						this.ctx.ui.requestRender();
					}
					return probe;
				},
				commit: async input => {
					if (!current()) throw new LoginPromptCancelled();
					const probe = input.probe?.reachable
						? input.probe
						: await probeLiteLLMConnection(input.credentials.baseUrl, input.credentials.apiKey);
					if (!current()) throw new LoginPromptCancelled();
					if (!probe.reachable)
						throw new Error("Could not reach the LiteLLM catalog. Check the gateway URL and API key.");
					await updateLiteLLMConnection(
						modelsPath,
						generateModelsYml(input.credentials.baseUrl, {
							apiBasePath: probe.apiBasePath,
							apiKeyLiteral: input.credentials.apiKey,
						}),
					);
				},
				recover: async request => (current() ? this.#showLoginRecovery(request) : "cancel"),
			});

			if (!current()) return false;
			if (flowResult.status === "cancelled") {
				this.ctx.showStatus("LiteLLM login cancelled. Existing configuration unchanged.");
				return false;
			}

			return true;
		} catch (error: unknown) {
			if (current())
				this.ctx.showError(`LiteLLM login failed: ${error instanceof Error ? error.message : String(error)}`);
			return false;
		}
	}

	async #handleVertexLogin(current: () => boolean): Promise<boolean> {
		const { modelRegistry, sessionId, settings } = this.ctx.session;
		try {
			const suggested =
				modelRegistry.authStorage.getVertexOAuthSelection(sessionId)?.project ??
				settings.inspectScopes("providers.vertexProject").userValue ??
				(process.env.GOOGLE_CLOUD_PROJECT?.trim() || process.env.GCLOUD_PROJECT?.trim()) ??
				(await readConfiguredGcloudProject().catch(() => undefined));
			if (!current()) return false;
			const entered = await this.#promptLoginValue(
				{
					message: suggested
						? `Confirm Vertex AI project ${suggested} in global, or enter another project ID.`
						: "Enter the Vertex AI project ID for global.",
					placeholder: suggested,
					allowEmpty: Boolean(suggested),
				},
				current,
			);
			const project = entered.trim() || suggested;
			if (!current() || !project) return false;
			if (!/^[a-z][a-z0-9-]{4,28}[a-z0-9]$|^[0-9]+$/.test(project))
				throw new ModelFamilyReviewError("Enter a valid Google Cloud project ID or project number.");
			await this.#authorizeProvider(VERTEX_FAMILY_PROVIDER, undefined, current, project);
			return current();
		} catch (error) {
			if (!current()) return false;
			if (error instanceof LoginPromptCancelled) this.ctx.showStatus("Vertex AI login cancelled.");
			else if (error instanceof ModelFamilyReviewError) this.ctx.showError(error.message);
			else this.ctx.showError("Vertex OAuth sign-in failed. Retry in /model using an official xcsh build.");
			return false;
		}
	}

	async #handleOAuthLogin(providerId: string, current: () => boolean): Promise<boolean> {
		if (!current() || (providerId !== "openai-codex" && providerId !== "abliteration")) return false;
		const openAICodexMethod = providerId === "openai-codex" ? await this.#selectOpenAICodexLoginMethod() : undefined;
		if (current && !current()) return false;
		if (providerId === "openai-codex" && !openAICodexMethod) {
			this.ctx.showStatus("ChatGPT login cancelled.");
			return false;
		}
		while (true) {
			if (current && !current()) return false;
			this.ctx.showStatus(`Logging in to ${providerId}…`);
			try {
				await this.#authorizeProvider(providerId, openAICodexMethod, current);
				break;
			} catch (error) {
				if (current && !current()) return false;
				if (error instanceof LoginPromptCancelled) {
					this.ctx.showStatus("Login cancelled.");
					return false;
				}
				if (providerId !== "abliteration") {
					this.ctx.showError(`Login failed: ${error instanceof Error ? error.message : String(error)}`);
					return false;
				}
				const rejected = abliterationError(error).code === "invalid_api_key";
				const action = await this.#showLoginRecovery(
					{
						stage: "validation",
						title: rejected ? "Abliteration API key rejected" : undefined,
						error: rejected
							? "Check the project API key and try again. Any saved key is still in place."
							: "Could not validate the project API key. Check the connection and try again.",
						canEdit: false,
					},
					"Abliteration",
				);
				if (action !== "retry") return false;
			}
		}
		return true;
	}

	async #authorizeProvider(
		providerId: string,
		openAICodexMethod?: "browser" | "device",
		current = () => true,
		vertexProject?: string,
	): Promise<void> {
		const manualInput = this.ctx.oauthManualInput;
		const { modelRegistry, sessionId } = this.ctx.session;
		const { authStorage } = modelRegistry;
		const supportsManualInput = vertexProject !== undefined || providerId === "openai-codex";
		const shouldOpenBrowser = supportsManualInput && getOpenAICodexLoginMethods()[0] === "browser";
		let endAuthorizationWait: (() => void) | undefined;
		let authorizationUrl: string | undefined;
		let deviceCode: string | undefined;
		let authorizationKind: OAuthAuthInfo["kind"] = "browser";

		const abort = new AbortController();
		const cancelled = Promise.withResolvers<never>();
		let closeAuthFrame: (() => void) | undefined;
		let authFrame: ConnectionInputComponent | undefined;
		const cancel = () => {
			const error = new LoginPromptCancelled();
			abort.abort(error);
			cancelled.reject(error);
		};
		const copySignInValue = async (value: string, label: string): Promise<boolean> => {
			if (abort.signal.aborted || !current()) return false;
			const result = await copyToClipboardWithDelivery(value).catch(() => undefined);
			if (abort.signal.aborted || !current()) return false;
			if (!result?.ok) {
				this.ctx.showWarning("Clipboard unavailable. Use the value shown in the sign-in prompt.");
				return false;
			}
			if (result.delivery === "copied") this.ctx.showStatus(`${label} copied.`);
			else this.ctx.showStatus("Clipboard request sent to the terminal.");
			return true;
		};
		const waitingInput = () => {
			const input = createLoginPromptInput({
				message: "Paste the redirect URL or authorization code",
				allowEmpty: true,
				secret: authorizationKind === "api-key",
			});
			input.onEscape = cancel;
			if (authorizationKind === "api-key") return input;
			input.onSubmit = () => {
				const typed = input.getValue().trim();
				const code = authorizationKind === "device" ? deviceCode : undefined;
				const copyText = code ?? authorizationUrl;
				if (copyText && /^(?:c|copy)$/iu.test(typed)) {
					void copySignInValue(copyText, code ? "One-time code" : "Sign-in URL");
				} else if (typed && authorizationKind === "browser") {
					manualInput.submit(typed);
				}
				input.setValue("");
			};
			return input;
		};
		const showAuthFrame = () => {
			abort.signal.throwIfAborted();
			if (!current()) throw new LoginPromptCancelled();
			if (authFrame) return authFrame;
			authFrame = new ConnectionInputComponent(
				`Sign in to ${getProviderDisplayName(providerId)}`,
				"Waiting for sign-in…",
				waitingInput(),
				() => this.ctx.ui.terminal?.rows ?? 24,
			);
			this.showSelector(done => {
				closeAuthFrame = done;
				return { component: authFrame!, focus: authFrame! };
			});
			return authFrame;
		};
		const loginCallbacks = {
			signal: abort.signal,
			method: openAICodexMethod,
			waitForDeviceCodePrompt: false,
			onAuth: (info: OAuthAuthInfo) => {
				const frame = showAuthFrame();
				authorizationUrl = safeRecoveryUrl(info.url);
				authorizationKind = info.kind ?? "browser";
				deviceCode = info.userCode;
				frame.content.clear();
				if (info.kind === "device" && info.userCode) presentDeviceCode(frame.content, info.url, info.userCode);
				else presentAuthLink(frame.content, info.url, { showUrl: info.kind === "api-key" });
				if (info.instructions) frame.content.addChild(new Text(theme.fg("muted", info.instructions), 0, 0));
				if (info.kind !== "device" && authorizationUrl)
					frame.content.addChild(
						new Text(
							theme.fg(
								"dim",
								info.kind === "api-key"
									? "Type c at the prompt to copy the Console URL."
									: "Type c at the prompt to copy the exact sign-in URL.",
							),
							0,
							0,
						),
					);
				if (supportsManualInput && authorizationKind === "browser")
					frame.content.addChild(new Text(theme.fg("dim", "Paste the redirect URL here after signing in."), 0, 0));
				this.ctx.ui.requestRender();
				if (shouldOpenBrowser && authorizationKind === "browser")
					void this.#launchHttpUrl(info.openUrl ?? info.url).then(result => {
						if (!result.ok && !abort.signal.aborted && current())
							this.ctx.showWarning(
								"Could not open the browser. Open the sign-in link above or type c to copy it.",
							);
					});
				endAuthorizationWait ??= this.#beginPromptSignal("input");
			},
			onPrompt: async (prompt: OAuthPrompt) => {
				if (abort.signal.aborted) throw new LoginPromptCancelled();
				const frame = showAuthFrame();
				const { promise, resolve, reject } = Promise.withResolvers<string>();
				const input = createLoginPromptInput(prompt);
				const restoreWaiting = () => {
					frame.input = waitingInput();
					frame.purpose = "Waiting for approval in your browser…";
					this.ctx.ui.requestRender();
				};
				input.onSubmit = () => {
					const value = input.getValue();
					const copyText = prompt.copyText ?? (authorizationKind === "device" ? undefined : authorizationUrl);
					if (copyText && /^(?:c|copy)$/i.test(value.trim())) {
						const copyingCode = Boolean(prompt.copyText);
						input.setValue("");
						void copySignInValue(copyText, copyingCode ? "One-time code" : "Sign-in URL").then(copied => {
							if (copied && copyingCode && !abort.signal.aborted && current() && frame.input === input) {
								restoreWaiting();
								resolve("");
							}
						});
					} else {
						restoreWaiting();
						resolve(value);
					}
				};
				input.onEscape = () => {
					cancel();
					reject(new LoginPromptCancelled());
				};
				frame.purpose = prompt.message;
				frame.input = input;
				this.ctx.ui.requestRender();
				const endPrompt = this.#beginPromptSignal("input");
				return promise.finally(endPrompt);
			},
			onProgress: (message: string) => {
				const frame = showAuthFrame();
				frame.purpose = message;
				this.ctx.ui.requestRender();
			},
			onManualCodeInput: supportsManualInput
				? () => {
						abort.signal.throwIfAborted();
						return manualInput.waitForInput(providerId);
					}
				: undefined,
		};
		let bindVertexAccess: ((sessionId: string) => void) | undefined;
		try {
			const login = authStorage.login(providerId as OAuthProvider, {
				...loginCallbacks,
				confirmVertexProject: vertexProject
					? async (token, loginId) => {
							if (!current()) throw new LoginPromptCancelled();
							showAuthFrame().purpose = "Checking the Gemini tier assignments on the confirmed project…";
							this.ctx.ui.requestRender();
							bindVertexAccess = await modelRegistry.vertexFamilyAccess.qualifyConnection(
								vertexProject,
								token,
								loginId,
								abort.signal,
							);
							if (!current()) throw new LoginPromptCancelled();
							return vertexProject;
						}
					: undefined,
			});
			await Promise.race([login, cancelled.promise]);
			bindVertexAccess?.(sessionId);
		} catch (error) {
			if (abort.signal.aborted) throw new LoginPromptCancelled();
			throw error;
		} finally {
			if (current()) closeAuthFrame?.();
			if (supportsManualInput) {
				manualInput.clear(`Manual OAuth input cleared for ${providerId}`);
			}
			endAuthorizationWait?.();
		}
	}

	#selectOpenAICodexLoginMethod(): Promise<"browser" | "device" | undefined> {
		const ordered = getOpenAICodexLoginMethods();
		const labels = ordered.map(method => (method === "browser" ? "Browser sign-in" : "Device code"));
		return new Promise(resolve => {
			this.showSelector(done => {
				const selector = new ConnectionChoiceComponent(
					"Sign in to ChatGPT",
					"Use your ChatGPT subscription.",
					labels.map((label, index) => ({
						label,
						description:
							ordered[index] === "browser"
								? "Open a browser on this computer to sign in."
								: "Open the sign-in page on another device; works over SSH.",
					})),
					index => {
						done();
						resolve(ordered[index]);
					},
					() => {
						done();
						resolve(undefined);
					},
					() => this.ctx.ui.terminal?.rows ?? 24,
				);
				return { component: selector, focus: selector };
			});
		});
	}

	#loggingOut = false;

	async #handleOAuthLogout(providerId: string): Promise<boolean> {
		if (this.#loggingOut) return false;
		const registry = this.ctx.session.modelRegistry;
		const modelsPath = path.join(getAgentDir(), "models.yml");
		this.#loggingOut = true;
		try {
			try {
				const hasStoredCredential = registry.authStorage.listPersistedProviderIds().includes(providerId);
				const isGateway = providerId === "litellm";
				const configuredGateway = isGateway && hasLiteLLMConnection(modelsPath);
				if (!hasStoredCredential && !configuredGateway) {
					this.ctx.showWarning(`No stored credential for ${getProviderDisplayName(providerId)}.`);
					return false;
				}
				if (hasStoredCredential) await registry.authStorage.logout(providerId);
				if (configuredGateway) await removeLiteLLMConnection(modelsPath);
				if (
					registry.authStorage.listPersistedProviderIds().includes(providerId) ||
					(isGateway && hasLiteLLMConnection(modelsPath))
				) {
					throw new Error("The connection is still stored in this profile.");
				}
			} catch (error) {
				this.ctx.showError(
					`Could not remove credentials for ${providerId}: ${error instanceof Error ? error.message : String(error)}`,
				);
				return false;
			}
			try {
				await registry.refresh("offline");
				await this.ctx.session.initializeModelFamily(true);
				if (providerId === "litellm" && hasLiteLLMEnv())
					this.ctx.showWarning("LiteLLM environment credentials are still available in this shell.");
				this.ctx.statusLine.invalidate();
				this.ctx.updateEditorBorderColor();
				this.ctx.chatContainer.addChild(new Spacer(1));
				this.ctx.chatContainer.addChild(
					new Text(theme.fg("success", `${theme.status.success} Successfully logged out of ${providerId}`), 1, 0),
				);
				this.ctx.ui.requestRender();
			} catch (error: unknown) {
				this.ctx.showWarning(
					`Credentials were removed, but provider refresh failed: ${error instanceof Error ? error.message : String(error)}`,
				);
			}
			return true;
		} finally {
			this.#loggingOut = false;
		}
	}

	async showProviderLogout(): Promise<void> {
		const registry = this.ctx.session.modelRegistry;
		const providers = new Set(registry.authStorage.listPersistedProviderIds());
		try {
			if (hasLiteLLMConnection(path.join(getAgentDir(), "models.yml"))) providers.add("litellm");
		} catch (error) {
			this.ctx.showWarning(
				`Could not read the configured LiteLLM gateway: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
		if (!providers.size) {
			this.ctx.showStatus("No stored provider credentials to remove.");
			return;
		}
		this.#chooseModelProvider(
			"Sign out of a model provider",
			"Select the connection to remove from this profile.",
			[...providers].map(id => ({
				label: MODEL_FAMILY_PROVIDERS.find(provider => provider.id === id)?.label ?? getProviderDisplayName(id),
				select: () => void this.#handleOAuthLogout(id),
			})),
			() => {},
		);
	}

	showDebugSelector(): void {
		this.showSelector(done => {
			const selector = new DebugSelectorComponent(this.ctx, done);
			return { component: selector, focus: selector };
		});
	}

	showSessionObserver(registry: SessionObserverRegistry): void {
		const observeKeys = this.ctx.keybindings.getKeys("app.session.observe");

		this.showSelector(done => {
			let cleanup: (() => void) | undefined;

			const selector = new SessionObserverOverlayComponent(
				registry,
				() => {
					cleanup?.();
					done();
				},
				observeKeys,
			);

			cleanup = registry.onChange(() => {
				selector.refreshFromRegistry();
				this.ctx.ui.requestRender();
			});

			return { component: selector, focus: selector };
		});
	}
}
