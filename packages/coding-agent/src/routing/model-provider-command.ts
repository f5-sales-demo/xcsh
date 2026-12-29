import { isModelFamilyId, MODEL_FAMILY_IDS, type ModelFamilyId } from "./model-families";

export const MODEL_PROVIDER_IDS = ["openai", "litellm", "abliteration", "google-vertex"] as const;
export type ModelProviderId = (typeof MODEL_PROVIDER_IDS)[number];

export const MODEL_PROVIDER_GROUPS = {
	openai: "openai-codex",
	litellm: "litellm",
	abliteration: "abliteration",
	"google-vertex": "google-vertex",
} as const;

export function modelProviderId(group: string): ModelProviderId | undefined {
	return MODEL_PROVIDER_IDS.find(id => MODEL_PROVIDER_GROUPS[id] === group);
}

export interface ModelProviderLoginOptions {
	method?: "browser" | "device";
	baseUrl?: string;
	project?: string;
	apiKeyEnv?: string;
	apiKeyStdin?: boolean;
}

export const modelProviderActions = {
	list: { description: "List provider connections and model families", usage: "[--json]" },
	login: { description: "Add or reconnect a model provider", usage: "<provider> [options]" },
	refresh: { description: "Refresh a provider catalog and access", usage: "<provider>" },
	apply: { description: "Apply a registered model family", usage: "<family>" },
	remove: { description: "Remove a saved provider connection", usage: "<provider> --confirm" },
} as const;

type Action = keyof typeof modelProviderActions;
type Surface = "shell" | "slash";
type ModelProviderCommand =
	| { action: "list"; json: boolean }
	| { action: "login"; provider: ModelProviderId; options: ModelProviderLoginOptions }
	| { action: "refresh"; provider: ModelProviderId }
	| { action: "apply"; family: ModelFamilyId }
	| { action: "remove"; provider: ModelProviderId; confirmed: boolean }
	| { action: "help"; topic?: Action };

const loginFlags: Record<ModelProviderId, readonly string[]> = {
	openai: ["--device-auth", "--browser-auth"],
	litellm: ["--base-url", "--api-key-env", "--api-key-stdin"],
	abliteration: ["--api-key-env", "--api-key-stdin"],
	"google-vertex": ["--project"],
};
const valueFlags = ["--base-url", "--project", "--api-key-env"];

export function modelProviderOptions(provider: ModelProviderId, surface: Surface): readonly string[] {
	return loginFlags[provider].filter(flag => surface === "shell" || flag !== "--api-key-stdin");
}

export function modelProviderHelp(surface: Surface, topic?: string): string {
	const prefix = surface === "shell" ? "xcsh models" : "/model";
	const rows = Object.entries(modelProviderActions).filter(([action]) => !topic || action === topic);
	const lines = rows.map(([action, { usage: defaultUsage, description }]) => {
		let usage: string = defaultUsage;
		if (surface === "slash" && action === "remove") usage = "<provider> [--confirm]";
		if (surface === "slash" && action === "list") return `${prefix} list  —  ${description}`;
		return `${prefix} ${action} ${usage}  —  ${description}`;
	});
	if (!topic || topic === "login") {
		for (const provider of MODEL_PROVIDER_IDS) {
			const options = modelProviderOptions(provider, surface).map(flag =>
				valueFlags.includes(flag)
					? `${flag} <${{ "--base-url": "url", "--project": "project", "--api-key-env": "name" }[flag]}>`
					: flag,
			);
			lines.push(`  ${provider}  ${options.join("  ")}`);
		}
	}
	if (topic === "apply") lines.push(`  Families: ${MODEL_FAMILY_IDS.join(", ")}`);
	if (topic === "refresh" || topic === "remove") lines.push(`  Providers: ${MODEL_PROVIDER_IDS.join(", ")}`);
	return lines.join("\n");
}

function parseLoginOptions(provider: ModelProviderId, tail: string[], surface: Surface): ModelProviderLoginOptions {
	const options: ModelProviderLoginOptions = {};
	const seen = new Set<string>();
	for (let index = 0; index < tail.length; index++) {
		const [flag, inline] = tail[index].split(/=(.*)/s, 2);
		if (!modelProviderOptions(provider, surface).includes(flag) || seen.has(flag))
			throw new Error(
				`Invalid or repeated login option. See ${surface === "shell" ? "xcsh models login --help" : "/model login --help"}.`,
			);
		seen.add(flag);
		const needsValue = valueFlags.includes(flag);
		const value = needsValue ? (inline ?? tail[++index]) : undefined;
		if (needsValue && (!value?.trim() || value.startsWith("-"))) throw new Error(`${flag} requires a value.`);
		if (!needsValue && inline !== undefined) throw new Error(`${flag} takes no value.`);
		switch (flag) {
			case "--device-auth":
			case "--browser-auth":
				if (options.method) throw new Error("Choose one ChatGPT sign-in method.");
				options.method = flag === "--device-auth" ? "device" : "browser";
				break;
			case "--base-url":
				options.baseUrl = value;
				break;
			case "--project":
				options.project = value;
				break;
			case "--api-key-env":
				if (!value || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(value))
					throw new Error("--api-key-env requires an environment variable name.");
				options.apiKeyEnv = value;
				break;
			case "--api-key-stdin":
				options.apiKeyStdin = true;
				break;
		}
	}
	if (options.apiKeyEnv && options.apiKeyStdin) throw new Error("Choose one API key input option.");
	return options;
}

export function parseModelProviderCommand(argv: readonly string[], surface: Surface): ModelProviderCommand {
	const [action = "list", target, ...tail] = argv;
	if (argv.length === 1 && ["help", "--help", "-h"].includes(action)) return { action: "help" };
	if (!Object.hasOwn(modelProviderActions, action)) throw new Error(modelProviderHelp(surface));
	if ((target === "--help" || target === "-h") && tail.length === 0)
		return { action: "help", topic: action as Action };
	if (action === "list") {
		if (target && (surface !== "shell" || target !== "--json" || tail.length))
			throw new Error(modelProviderHelp(surface, action));
		return { action, json: target === "--json" };
	}
	if (action === "apply") {
		if (!target || !isModelFamilyId(target) || tail.length)
			throw new Error(`Choose a registered family.\n${modelProviderHelp(surface, action)}`);
		return { action, family: target };
	}
	const provider = MODEL_PROVIDER_IDS.find(id => id === target);
	if (!provider) throw new Error(modelProviderHelp(surface, action));
	if (action === "login") return { action, provider, options: parseLoginOptions(provider, tail, surface) };
	if (action === "refresh" && !tail.length) return { action, provider };
	if (action === "remove" && tail.length === 1 && tail[0] === "--confirm")
		return { action, provider, confirmed: true };
	if (action === "remove" && surface === "slash" && !tail.length) return { action, provider, confirmed: false };
	throw new Error(modelProviderHelp(surface, action));
}
