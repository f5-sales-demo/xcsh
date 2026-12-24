import { beforeAll, describe, expect, it, vi } from "bun:test";
import { getOAuthProviders } from "@f5-sales-demo/pi-ai";
import { visibleWidth } from "@f5-sales-demo/pi-tui";
import { OAuthSelectorComponent } from "../src/modes/components/oauth-selector";
import {
	ADD_PROVIDER_ID,
	buildProviderManagementOptions,
	getLoginOptions,
} from "../src/modes/controllers/login-options";
import { initTheme } from "../src/modes/theme/theme";
import type { AuthStorage } from "../src/session/auth-storage";

beforeAll(() => {
	initTheme();
});

function createSelector(
	mode: "login" | "logout" = "login",
	authenticated = false,
	options?: ConstructorParameters<typeof OAuthSelectorComponent>[4],
) {
	const onSelect = vi.fn();
	const onCancel = vi.fn();
	const authStorage = {
		hasAuth: (provider: string) =>
			authenticated && (provider === "google-antigravity" || provider === "openai-codex"),
		has: (provider: string) => authenticated && (provider === "google-antigravity" || provider === "openai-codex"),
	} as unknown as AuthStorage;
	const selector = new OAuthSelectorComponent(mode, authStorage, onSelect, onCancel, options);
	return { selector, onSelect, onCancel };
}

function renderText(selector: OAuthSelectorComponent): string {
	return Bun.stripANSI(selector.render(100).join("\n"));
}

describe("OAuthSelectorComponent provider search", () => {
	for (const width of [40, 100]) {
		it(`wraps the selected provider's full compact value and ANSI Unicode description at width ${width}`, () => {
			const name = "Synthetic Provider With A Complete Extended Display Name";
			const description =
				"Read the ANSI café 東京 provider guidance completely before starting this synthetic authentication flow.";
			const { selector } = createSelector("login", false, {
				rows: () => 24,
				providers: [
					{
						id: "synthetic-provider-with-a-complete-identifier",
						name,
						description: `\u001b[33m${description}\u001b[39m`,
						kind: "oauth",
						available: true,
					},
				],
			});
			const rendered = selector.render(width);
			const read = (lines: string[]) =>
				lines
					.map(line => Bun.stripANSI(line).slice(1, -1).trim())
					.join(" ")
					.replace(/\s+/g, " ");
			expect(rendered.every(line => visibleWidth(line) === width)).toBe(true);
			expect(read(rendered)).toContain(name);
			const pages = [read(rendered)];
			for (let i = 0; i < 4; i++) {
				selector.handleInput("\x1b[6~");
				pages.push(read(selector.render(width)));
			}
			for (const phrase of ["Read the ANSI café 東京", "synthetic authentication flow."])
				expect(pages.some(page => page.includes(phrase))).toBe(true);
		});
	}

	it("opens the A–Z catalog on Abliteration and shows its action even in a narrow pane", () => {
		const { selector, onSelect } = createSelector("login", false, { rows: () => 20 });
		const screen = () => Bun.stripANSI(selector.render(60).join("\n"));
		expect(screen()).toContain("Search providers:");
		expect(screen()).toMatch(/Abliteration +API key/);
		expect(screen()).toContain("Enter: connect");
		selector.handleInput("\x1b[C");
		expect(screen()).toContain("Connect a provider");
		selector.handleInput("\r");
		expect(onSelect).toHaveBeenCalledWith("abliteration");
	});

	it("pages provider details without changing the highlighted provider", () => {
		const { selector, onSelect } = createSelector("login", false, { rows: () => 13 });
		const screen = () => Bun.stripANSI(selector.render(40).join("\n"));
		expect(screen()).toMatch(/[❯>] Abliteration/);
		selector.handleInput("\x1b[6~");
		expect(screen()).toMatch(/[❯>] Abliteration/);
		selector.handleInput("\r");
		expect(onSelect).toHaveBeenCalledTimes(1);
		expect(onSelect).toHaveBeenCalledWith("abliteration");
	});
	it("ranks exact display names and IDs ahead of prefixes and description matches", () => {
		const { selector, onSelect } = createSelector("login", false, {
			catalogProviders: [
				{ id: "description", name: "A Description Match", description: "focus", kind: "oauth", available: true },
				{ id: "focus-extra", name: "B Prefix Match", kind: "oauth", available: true },
				{ id: "focus", name: "Z Exact Match", kind: "oauth", available: true },
			],
		});
		for (const key of "focus") selector.handleInput(key);
		selector.handleInput("\r");
		expect(onSelect).toHaveBeenCalledWith("focus");
		selector.resumeValidation();
		selector.handleInput("\x1b[B");
		selector.handleInput("\r");
		expect(onSelect).toHaveBeenLastCalledWith("focus-extra");
	});

	it("Enter chooses a connected family and Tab exposes reconnect separately", () => {
		const onChooseModel = vi.fn();
		const { selector, onSelect } = createSelector("login", true, {
			canChooseModel: id => id === "openai-codex",
			onChooseModel,
		});
		for (const key of "chatgpt") selector.handleInput(key);
		expect(renderText(selector)).toContain("Enter: choose family");
		expect(renderText(selector)).toContain("Reconnect");
		selector.handleInput("\r");
		expect(onChooseModel).toHaveBeenCalledTimes(1);
		expect(onChooseModel).toHaveBeenCalledWith("openai-codex");
		expect(onSelect).not.toHaveBeenCalled();
		selector.resumeValidation();
		selector.handleInput("\t");
		selector.handleInput("\r");
		expect(onSelect).toHaveBeenCalledTimes(1);
		expect(onSelect).toHaveBeenCalledWith("openai-codex");
	});
	it("exposes exactly one canonical ChatGPT provider", () => {
		expect(getOAuthProviders().filter(provider => provider.id.startsWith("openai-codex"))).toEqual([
			expect.objectContaining({ id: "openai-codex", name: "ChatGPT Plus/Pro (Codex Subscription)" }),
		]);
		const selector = createSelector("login", true).selector;
		for (const character of "openai-codex") selector.handleInput(character);
		const rendered = renderText(selector);
		expect(rendered).toContain("ChatGPT");
		expect(rendered).not.toContain("ChatGPT Plus/Pro (Browser callback)");
		expect(rendered).toContain("Credentials saved");
	});

	it("renders honest normalized access and picker-scope labels", () => {
		const selector = createSelector("login", false, {
			getAccessState: provider => ({
				provider,
				configured: true,
				credentialSource: provider === "vllm" ? "keyless" : "stored-oauth",
				status: provider === "anthropic" ? "reauth-required" : "configured-unverified",
				catalogFreshness: "none",
				selectable: false,
			}),
			isExcluded: provider => provider === "anthropic",
		}).selector;
		for (const character of "anthropic") selector.handleInput(character);
		const rendered = renderText(selector);
		expect(rendered).toContain("Sign-in required");
		expect(rendered).not.toContain("excluded from picker");
		expect(rendered).not.toContain("logged in");
	});

	it("identifies keyless providers without calling them logged in", () => {
		const selector = createSelector("login", false, {
			getAccessState: provider => ({
				provider,
				configured: provider === "vllm",
				credentialSource: provider === "vllm" ? "keyless" : undefined,
				status: provider === "vllm" ? "configured-unverified" : "unconfigured",
				catalogFreshness: "none",
				selectable: provider === "vllm",
			}),
		}).selector;
		for (const character of "vllm") selector.handleInput(character);
		const rendered = renderText(selector);
		expect(rendered).toContain("Credentials saved");
		expect(rendered).not.toContain("logged in");
	});

	it("renders an explicitly configured keyless provider as available after successful validation", async () => {
		const selector = createSelector("login", false, {
			getAccessState: provider => ({
				provider,
				configured: provider === "vllm",
				credentialSource: provider === "vllm" ? "keyless" : undefined,
				status: provider === "vllm" ? "connected" : "unconfigured",
				catalogFreshness: provider === "vllm" ? "fresh" : "none",
				selectable: provider === "vllm",
			}),
			validateAccess: async provider => ({
				provider,
				configured: true,
				credentialSource: "keyless",
				status: "connected",
				catalogFreshness: "fresh",
				selectable: true,
			}),
		}).selector;
		for (const character of "vllm") selector.handleInput(character);
		await Bun.sleep(0);

		const rendered = renderText(selector);
		expect(rendered).toContain("Ready");
		expect(rendered).not.toContain("Connected");
		expect(rendered).not.toContain("logged in");
	});

	it("reports an unreachable keyless provider instead of claiming it is configured", async () => {
		const selector = createSelector("login", false, {
			getAccessState: provider => ({
				provider,
				configured: true,
				credentialSource: provider === "vllm" ? "keyless" : undefined,
				status: provider === "vllm" ? "unreachable" : "unconfigured",
				catalogFreshness: "none",
				selectable: false,
			}),
		}).selector;
		for (const character of "vllm") selector.handleInput(character);

		const rendered = renderText(selector);
		expect(rendered).toContain("Unreachable");
		expect(rendered).not.toContain("Credentials saved");
		expect(rendered).not.toContain(" connected");
		expect(rendered).not.toContain("logged in");
	});

	it("shows only relevant providers plus Add provider in the default login view", () => {
		const providers = buildProviderManagementOptions({
			mode: "login",
			providerInventory: ["anthropic", "github-copilot"],
			configuredProviderIds: [],
			providerAllowlist: [],
			excludedProviderIds: ["github-copilot"],
			getAccessState: provider => ({
				provider,
				configured: provider === "anthropic" || provider === "github-copilot",
				credentialSource: provider === "anthropic" || provider === "github-copilot" ? "stored-oauth" : undefined,
				status: provider === "anthropic" || provider === "github-copilot" ? "connected" : "unconfigured",
				catalogFreshness: provider === "anthropic" || provider === "github-copilot" ? "fresh" : "none",
				selectable: provider === "anthropic" || provider === "github-copilot",
			}),
			getPickerMetadata: () => undefined,
			hasStoredCredential: provider => provider === "anthropic" || provider === "github-copilot",
		});
		const { selector } = createSelector("login", false, {
			providers,
			catalogProviders: getLoginOptions(),
			getAccessState: provider => ({
				provider,
				configured: provider === "anthropic",
				credentialSource: provider === "anthropic" ? "stored-oauth" : undefined,
				status: provider === "anthropic" ? "connected" : "unconfigured",
				catalogFreshness: provider === "anthropic" ? "fresh" : "none",
				selectable: provider === "anthropic",
			}),
		});

		const rendered = renderText(selector);
		expect(rendered).toContain("Anthropic");
		expect(rendered).toContain("Add provider…");
		expect(rendered).not.toContain("GitHub Copilot");
		expect(rendered).not.toContain("LM Studio");
		expect(rendered).not.toContain("Ollama");

		expect(providers[0]?.id).toBe(ADD_PROVIDER_ID);
		selector.handleInput("\t");
		selector.handleInput("\n");
		for (const character of "lm-studio") selector.handleInput(character);
		expect(renderText(selector)).toContain("LM Studio");
	});

	it("keeps Add provider available when a catalog provider is searched by name", () => {
		const providers = buildProviderManagementOptions({
			mode: "login",
			providerInventory: ["anthropic"],
			configuredProviderIds: ["anthropic"],
			providerAllowlist: [],
			getAccessState: () => undefined,
			getPickerMetadata: () => undefined,
			hasStoredCredential: provider => provider === "anthropic",
		});
		const { selector, onSelect } = createSelector("login", false, { providers, rows: () => 20 });

		const management = renderText(selector);
		for (const character of "abliteration") selector.handleInput(character);
		const narrowRows = selector.render(48);
		expect(narrowRows.every(line => visibleWidth(line) === 48)).toBe(true);
		expect(Bun.stripANSI(narrowRows.join("\n"))).toContain("Add provider…");
		expect(onSelect).not.toHaveBeenCalled();

		selector.handleInput("\r");
		const catalog = renderText(selector);
		expect(catalog).toContain("Connect a provider");
		expect(catalog).toContain("Abliteration");
		expect(catalog).not.toContain("ChatGPT");
		expect(onSelect).not.toHaveBeenCalled();

		selector.handleInput("\r");
		expect(onSelect).toHaveBeenCalledWith("abliteration");
		expect(management).toContain("Actions");
	});

	it("opens a searchable catalog when no connections exist", () => {
		const providers = buildProviderManagementOptions({
			mode: "login",
			providerInventory: [],
			configuredProviderIds: [],
			providerAllowlist: [],
			getAccessState: provider => ({
				provider,
				configured: false,
				status: "unconfigured",
				catalogFreshness: "none",
				selectable: false,
			}),
			getPickerMetadata: () => undefined,
			hasStoredCredential: () => false,
		});
		const { selector } = createSelector("login", false, { providers });
		const rendered = renderText(selector);
		expect(rendered).toContain("Connect a provider");
		expect(rendered).toContain("Abliteration");
		expect(rendered).not.toContain("LM Studio");
		expect(rendered).not.toContain("Ollama");
	});

	it("groups related transports into one management entry and renders sanitized details", () => {
		const providers = buildProviderManagementOptions({
			mode: "login",
			providerInventory: ["litellm", "anthropic"],
			configuredProviderIds: ["litellm", "anthropic"],
			providerAllowlist: ["litellm", "anthropic"],
			getAccessState: provider => ({
				provider,
				configured: provider === "litellm" || provider === "anthropic",
				credentialSource: provider === "litellm" || provider === "anthropic" ? "configuration" : undefined,
				status: provider === "litellm" || provider === "anthropic" ? "unreachable" : "unconfigured",
				catalogFreshness: provider === "litellm" || provider === "anthropic" ? "stale" : "none",
				failureReason: provider === "litellm" || provider === "anthropic" ? "401 Bearer [redacted]" : undefined,
				lastCheckedAt: provider === "litellm" || provider === "anthropic" ? 1_788_889_600_000 : undefined,
				selectable: false,
			}),
			getPickerMetadata: provider =>
				provider === "litellm" || provider === "anthropic"
					? { groupId: "litellm", groupLabel: "LiteLLM" }
					: undefined,
			hasStoredCredential: () => false,
		});
		expect(providers.filter(provider => provider.id !== ADD_PROVIDER_ID)).toEqual([
			expect.objectContaining({ id: "litellm", name: "LiteLLM", providerIds: ["litellm", "anthropic"] }),
		]);

		const { selector } = createSelector("login", false, {
			providers,
			getAccessState: provider => ({
				provider,
				configured: true,
				credentialSource: "configuration",
				status: "unreachable",
				catalogFreshness: "stale",
				failureReason: "401 Bearer [redacted]",
				lastCheckedAt: 1_788_889_600_000,
				selectable: false,
			}),
			isExcluded: provider => provider === "anthropic",
		});
		selector.handleInput("\x1b[B");
		selector.handleInput("\x1b[C");
		const details = renderText(selector);
		expect(details).toContain("Edit connection");
		expect(details).toContain("Local / proxy");
		expect(details).toContain("Unreachable");
		expect(details).toContain("401 Bearer [redacted]");
		expect(providers[1]?.providerIds).toEqual(["litellm", "anthropic"]);
	});

	it("surfaces a failed route on a grouped management entry", () => {
		const { selector } = createSelector("login", false, {
			providers: [
				{
					id: "litellm",
					kind: "local",
					name: "LiteLLM",
					available: true,
					providerIds: ["litellm", "anthropic"],
				},
			],
			getAccessState: provider => ({
				provider,
				configured: true,
				credentialSource: "configuration",
				status: provider === "litellm" ? "connected" : "unreachable",
				catalogFreshness: provider === "litellm" ? "fresh" : "stale",
				selectable: provider === "litellm",
			}),
		});

		expect(renderText(selector)).toContain("Unreachable");
		expect(renderText(selector)).not.toContain("Connected");
	});

	it("limits logout to providers with removable stored credentials", () => {
		const providers = buildProviderManagementOptions({
			mode: "logout",
			providerInventory: ["anthropic", "openai", "vllm"],
			configuredProviderIds: ["vllm"],
			providerAllowlist: [],
			getAccessState: () => undefined,
			getPickerMetadata: () => undefined,
			hasStoredCredential: provider => provider === "anthropic",
		});
		expect(providers.map(provider => provider.id)).toEqual(["anthropic"]);
	});

	it("keeps custom configured providers manageable without starting an unknown OAuth flow", () => {
		const providers = buildProviderManagementOptions({
			mode: "login",
			providerInventory: ["private-gateway"],
			configuredProviderIds: ["private-gateway"],
			providerAllowlist: [],
			getAccessState: provider => ({
				provider,
				configured: provider === "private-gateway",
				credentialSource: provider === "private-gateway" ? "configuration" : undefined,
				status: provider === "private-gateway" ? "configured-unverified" : "unconfigured",
				catalogFreshness: "none",
				selectable: provider === "private-gateway",
			}),
			getPickerMetadata: () => undefined,
			hasStoredCredential: () => false,
		});
		expect(providers[1]).toMatchObject({ id: "private-gateway", action: "manage-only" });

		const { selector, onSelect } = createSelector("login", false, {
			providers,
			getAccessState: provider => ({
				provider,
				configured: true,
				credentialSource: "configuration",
				status: "configured-unverified",
				catalogFreshness: "none",
				selectable: true,
			}),
		});
		selector.handleInput("\x1b[B");
		selector.handleInput("\n");
		expect(renderText(selector)).toContain("private-gateway");
		expect(onSelect).not.toHaveBeenCalled();
	});

	it("renders a bounded provider viewport with position and input guidance", () => {
		const { selector } = createSelector();
		const rendered = renderText(selector);

		expect(rendered).toContain("Search providers:");
		expect(rendered).toContain("Search providers");
		expect(rendered).not.toContain("Enter: select");
		expect(rendered).toContain("Abliteration");
	});

	it("filters by provider name or ID and selects from only the visible matches", () => {
		const { selector, onSelect } = createSelector();

		for (const character of "openai-codex") selector.handleInput(character);

		const rendered = renderText(selector);
		expect(rendered).toContain("ChatGPT");
		expect(rendered).not.toContain("ChatGPT Plus/Pro (Browser callback)");
		expect(rendered).not.toContain("Anthropic");
		expect(rendered).toContain("Search providers: openai-codex");

		selector.handleInput("\n");
		expect(onSelect).toHaveBeenCalledWith("openai-codex");
	});

	it("shows an empty state for unmatched input and does not select", () => {
		const { selector, onSelect } = createSelector();

		for (const character of "no-such-provider") selector.handleInput(character);

		expect(renderText(selector)).toContain("No matching providers");
		selector.handleInput("\n");
		expect(onSelect).not.toHaveBeenCalled();
	});

	it("clears a non-empty filter before Escape cancels the selector", () => {
		const { selector, onCancel } = createSelector();
		for (const character of "litellm") selector.handleInput(character);

		selector.handleInput("\x1b");
		expect(onCancel).not.toHaveBeenCalled();
		expect(renderText(selector)).toContain("Search providers:");

		selector.handleInput("\x1b");
		expect(onCancel).toHaveBeenCalledTimes(1);
	});

	it("keeps the selected row visible when navigating beyond the first page", () => {
		const { selector } = createSelector();
		for (let index = 0; index < 20; index += 1) selector.handleInput("\x1b[B");

		const rendered = renderText(selector);
		expect(rendered).not.toContain("Enter: select");
		expect(rendered).not.toContain("Anthropic");
		expect(rendered).toMatch(/[❯>] /);
	});

	it("keeps generic and Enterprise Antigravity credentials as distinct routes", () => {
		const login = createSelector("login", true).selector;
		for (const character of "google-antigravity-enterprise") login.handleInput(character);
		expect(renderText(login)).toContain("Google Antigravity Enterprise");

		const logout = createSelector("logout", true).selector;
		for (const character of "antigravity") logout.handleInput(character);
		const rendered = renderText(logout);
		expect(rendered).toContain("Antigravity");
		expect(rendered).toContain("Google Antigravity Enterprise");
		expect(rendered).toContain("Search providers: antigravity");
	});
});

it("uses reconnect as the primary action when stored ChatGPT credentials were rejected", () => {
	const onChooseModel = vi.fn();
	const { selector, onSelect } = createSelector("login", true, {
		initialProvider: "openai-codex",
		canChooseModel: () => true,
		onChooseModel,
		getAccessState: provider => ({
			provider,
			configured: true,
			credentialSource: "stored-oauth",
			status: "reauth-required",
			catalogFreshness: "stale",
			selectable: false,
		}),
	});
	const wide = renderText(selector);
	const narrow = Bun.stripANSI(selector.render(40).join("\n"));
	expect(wide.match(/Sign-in required/g)?.length).toBeGreaterThan(0);
	expect(wide).toContain("Enter: reconnect");
	expect(narrow).toContain("Enter: reconnect");
	selector.handleInput("\r");
	expect(onSelect).toHaveBeenCalledWith("openai-codex");
	expect(onChooseModel).not.toHaveBeenCalled();
});
