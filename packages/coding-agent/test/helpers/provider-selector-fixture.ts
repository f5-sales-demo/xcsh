import {
	createThinkingConfig,
	getOpenAICodexLoginMethods,
	type Model,
	type OAuthController,
} from "@f5-sales-demo/pi-ai";
import { Container } from "@f5-sales-demo/pi-tui";
import { TempDir } from "@f5-sales-demo/pi-utils";
import type { ProviderAccessState } from "../../src/config/model-registry";
import { Settings } from "../../src/config/settings";
import { SelectorController } from "../../src/modes/controllers/selector-controller";
import { OAuthManualInputManager } from "../../src/modes/oauth-manual-input";
import type { InteractiveModeContext } from "../../src/modes/types";

const gateway = "https://gateway.example.test";
const models: Model[] = [
	["anthropic", "claude-opus-5-5"],
	["anthropic", "claude-sonnet-5-5"],
	["anthropic", "claude-haiku-5-5"],
	["litellm", "gpt-6.2-terra"],
	["litellm", "gpt-6.2-luna"],
	["litellm", "gpt-6.2-sol"],
].map(([provider, id]) => ({
	provider,
	id,
	name: id,
	api: provider === "anthropic" ? "anthropic-messages" : "openai-responses",
	baseUrl: gateway,
	reasoning: true,
	input: ["text"],
	contextWindow: 200000,
	maxTokens: 8192,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	thinking: createThinkingConfig(["low", "medium", "high"]),
	litellmAudit: { capability: "agent", expiresAt: Infinity, credential: "fixture" },
}));

/** Drive the deployed selector controller with a synthetic provider catalog. */
export async function captureProviderWizard(columns: number, rows: number) {
	const profile = TempDir.createSync("xcsh-provider-selector-fixture-");
	try {
		const settings = await Settings.open({ agentDir: profile.path(), inMemory: true });
		const editorContainer = new Container();
		const editor = new Container();
		let connected = false;
		const controller = new SelectorController({
			editorContainer,
			editor,
			settings,
			oauthManualInput: new OAuthManualInputManager(),
			ui: { terminal: { rows, columns }, requestRender() {}, setFocus() {} },
			showStatus() {},
			showError() {},
			showWarning() {},
			session: {
				sessionId: "provider-wizard-fixture",
				scopedModels: [],
				getModelPickerStatus: () => ({ savedFamily: "none", launchModel: false }),
				modelRegistry: {
					getLiteLLMAnthropicMessagesRoute: () => ({ provider: "anthropic", baseUrl: gateway }),
					getProviderAccessState: (provider: string): ProviderAccessState => {
						const configured = connected && (provider === "litellm" || provider === "anthropic");
						return {
							provider,
							configured,
							selectable: configured,
							credentialSource: configured ? "configuration" : undefined,
							status: configured ? "connected" : "unconfigured",
							catalogFreshness: configured ? "fresh" : "none",
						};
					},
					getAvailable: () => models,
					getProviderDiscoveryState: (provider: string) => ({
						status: "ok",
						stale: false,
						models: models.filter(model => model.provider === provider).map(model => model.id),
					}),
					authStorage: {
						listPersistedProviderIds: () => (connected ? ["litellm"] : []),
						login: async (_provider: string, callbacks: OAuthController) => {
							callbacks.onAuth?.({
								kind: "device",
								url: "https://login.example.test/device",
								userCode: "ABCD-EFGH",
								instructions: "Enter the one-time code in your browser.",
							});
							const { promise, reject } = Promise.withResolvers<never>();
							callbacks.signal?.addEventListener("abort", () => reject(callbacks.signal?.reason), {
								once: true,
							});
							return promise;
						},
					},
				},
			},
		} as unknown as InteractiveModeContext);
		const key = (value: string) => editorContainer.children[0]?.handleInput?.(value);
		const render = () => editorContainer.render(columns);

		await controller.showModelSetup(() => {});
		const addProvider = render();
		key("\x1b[B");
		key("\r");
		const signInMethod = render();
		if (getOpenAICodexLoginMethods()[0] !== "device") key("\x1b[B");
		key("\r");
		await Bun.sleep(0);
		const deviceSignIn = render();
		key("\x1b");
		await Bun.sleep(0);
		key("\x1b");

		connected = true;
		controller.showModelSelector();
		const connectedProviders = render();
		key("\r");
		const modelFamilies = render();
		key("\x1b");
		for (let index = 0; index < 4; index++) key("\x1b[B");
		key("\r");
		key("\r");
		const removeConfirmation = render();
		key("\x1b");
		key("\x1b");
		return { addProvider, signInMethod, deviceSignIn, connectedProviders, modelFamilies, removeConfirmation };
	} finally {
		profile.removeSync();
	}
}
