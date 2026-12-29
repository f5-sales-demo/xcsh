import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import { Writable } from "node:stream";
import type { OAuthPrompt } from "@f5-sales-demo/pi-ai";
import { getProjectDir, isRecord } from "@f5-sales-demo/pi-utils";
import { Args, CliUsageError, Command, Flags, formatCommandHelp } from "@f5-sales-demo/pi-utils/cli";
import { ModelRegistry } from "../config/model-registry";
import { Settings } from "../config/settings";
import { modelProviderHelp, parseModelProviderCommand } from "../routing/model-provider-command";
import {
	formatModelProviderList,
	formatModelProviderRemoval,
	ModelProviderCancelled,
	ModelProviderOperations,
	modelProviderInputKey,
	modelProviderLabel,
} from "../routing/model-provider-operations";
import { discoverAuthStorage } from "../sdk";
import { openHttpUrl } from "../utils/open";

async function readLifecycle(file: string): Promise<Map<string, "active" | "deprecated">> {
	const value: unknown = JSON.parse(await readFile(file, "utf8"));
	if (!isRecord(value)) throw new Error("The lifecycle file must map exact model IDs to lifecycle records");
	const entries = new Map<string, "active" | "deprecated">();
	for (const [id, entry] of Object.entries(value)) {
		if (
			!isRecord(entry) ||
			(entry.status !== "active" && entry.status !== "deprecated") ||
			typeof entry.source !== "string" ||
			!entry.source.trim()
		)
			throw new Error("Each lifecycle record needs active/deprecated status and a provider or gateway-owner source");
		entries.set(id, entry.status);
	}
	return entries;
}

export class ModelsAudit extends Command {
	static description = "Audit LiteLLM model quality and tool support";
	static flags = {
		provider: Flags.string({ required: true, options: ["litellm"], description: "Provider to audit" }),
		model: Flags.string({ description: "Audit one exact catalog model ID" }),
		lifecycle: Flags.string({ description: "Private JSON file with provider or gateway-owner lifecycle evidence" }),
		json: Flags.boolean({ description: "Output JSON" }),
	};

	async run(): Promise<void> {
		const { flags } = await this.parse(ModelsAudit);
		const authStorage = await discoverAuthStorage();
		try {
			const registry = new ModelRegistry(authStorage);
			const results = await registry.auditLiteLLM({
				model: flags.model,
				lifecycle: flags.lifecycle ? await readLifecycle(flags.lifecycle) : undefined,
			});
			if (flags.json) {
				console.log(JSON.stringify({ provider: "litellm", models: results }, null, 2));
			} else {
				for (const row of results)
					console.log(
						[
							row.id,
							row.lifecycle,
							row.status === "chat" ? "Chat only" : row.status,
							row.transport,
							row.failedCheck,
						]
							.filter(Boolean)
							.join("  "),
					);
			}
		} finally {
			authStorage.close();
		}
	}
}

export function formatModelsHelp(bin: string, action?: string): string {
	if (action === "audit") return formatCommandHelp(bin, "models audit", ModelsAudit);
	const help = modelProviderHelp("shell", action);
	return action
		? help
		: `${help}\n${bin} models audit --provider litellm [options]  —  Audit model quality and tool support`;
}

async function readPipedKey(): Promise<string> {
	if (process.stdin.isTTY) throw new Error("Pipe the API key into --api-key-stdin or use the masked prompt.");
	let key = "";
	for await (const chunk of process.stdin) {
		key += String(chunk);
		if (Buffer.byteLength(key) > 16 * 1024) throw new Error("The piped API key is too long.");
	}
	key = key.trim();
	if (!key || /[\r\n]/.test(key)) throw new Error("Supply one non-empty API key on stdin.");
	return key;
}

async function promptInShell(prompt: OAuthPrompt, signal: AbortSignal): Promise<string> {
	if (!process.stdin.isTTY || !process.stderr.isTTY)
		throw new Error(
			prompt.secret
				? "Supply --api-key-env or --api-key-stdin."
				: "Supply the required login option or use an interactive terminal.",
		);
	signal.throwIfAborted();
	const output = prompt.secret ? new Writable({ write: (_chunk, _encoding, done) => done() }) : process.stderr;
	const line = createInterface({ input: process.stdin, output, terminal: true });
	const closed = new AbortController();
	line.once("close", () => closed.abort(new ModelProviderCancelled()));
	line.once("SIGINT", () => closed.abort(new ModelProviderCancelled()));
	try {
		if (prompt.secret) process.stderr.write(`${prompt.message} (hidden): `);
		return await line.question(prompt.secret ? "" : `${prompt.message}: `, {
			signal: AbortSignal.any([signal, closed.signal]),
		});
	} finally {
		line.close();
		if (prompt.secret) process.stderr.write("\n");
	}
}

export default class Models extends Command {
	static description = "Manage model providers and families";
	static args = { action: Args.string({ description: "list, login, refresh, apply, remove, or audit" }) };

	async run(): Promise<void> {
		const [action, ...tail] = this.argv;
		if (action === "audit") return new ModelsAudit(tail, this.config).run();
		let command: ReturnType<typeof parseModelProviderCommand>;
		try {
			command = parseModelProviderCommand(this.argv, "shell");
		} catch (error) {
			throw new CliUsageError(error instanceof Error ? error.message : String(error));
		}
		if (command.action === "help") {
			console.log(formatModelsHelp(this.config.bin, command.topic));
			return;
		}

		const settings = await Settings.init({ cwd: getProjectDir() });
		const auth = await discoverAuthStorage(settings.getAgentDir());
		const sessionId = randomUUID();
		const registry = new ModelRegistry(auth, join(settings.getAgentDir(), "models.yml"), {
			getProviderOrder: () => settings.get("modelProviderOrder"),
			getVertexProject: () => settings.inspectScopes("providers.vertexProject").userValue,
			supportedModelsOnly: true,
			getOpenAIContextTier: () => settings.get("providers.openaiContextTier"),
			getLiteLLMContextTier: () => settings.get("providers.litellmContextTier"),
		});
		const operations = new ModelProviderOperations(registry, settings);
		try {
			switch (command.action) {
				case "list": {
					await registry.refresh("offline");
					const list = operations.list();
					console.log(command.json ? JSON.stringify(list, null, 2) : formatModelProviderList(list));
					break;
				}
				case "login": {
					const { provider, options } = command;
					const apiKey = options.apiKeyStdin ? await readPipedKey() : modelProviderInputKey(options);
					const abort = new AbortController();
					const cancel = () => abort.abort(new ModelProviderCancelled());
					const prompt = (value: OAuthPrompt) => promptInShell(value, abort.signal);
					process.once("SIGINT", cancel);
					try {
						await operations.login(
							provider,
							sessionId,
							{ ...options, apiKey },
							{
								prompt,
								oauth: {
									signal: abort.signal,
									waitForDeviceCodePrompt: false,
									onAuth: info => {
										if (info.kind === "device" && info.userCode) {
											process.stderr.write(
												`Open ${info.url} and enter the one-time code: ${info.userCode}\n`,
											);
										} else {
											process.stderr.write(`Open this URL in your browser:\n${info.url}\n`);
											if (process.stdin.isTTY && info.kind !== "api-key")
												void openHttpUrl(info.openUrl ?? info.url);
										}
									},
									onProgress: message => process.stderr.write(`${message}\n`),
									onPrompt: prompt,
									onManualCodeInput:
										process.stdin.isTTY && process.stderr.isTTY
											? () => prompt({ message: "Paste the authorization code or redirect URL" })
											: () => new Promise(() => {}),
								},
							},
						);
						console.log(`Saved the ${modelProviderLabel(provider)} connection.`);
						await registry.refresh("offline");
					} finally {
						abort.abort();
						process.removeListener("SIGINT", cancel);
					}
					break;
				}
				case "refresh":
					await registry.refresh("offline");
					await operations.refresh(command.provider, sessionId);
					console.log(`Refreshed ${modelProviderLabel(command.provider)}.`);
					break;
				case "apply": {
					await registry.refresh("offline");
					const review = await operations.reviewFamily(command.family, sessionId);
					await operations.applyFamily(command.family, sessionId, review);
					console.log(`Saved model family ${command.family}.`);
					break;
				}
				case "remove": {
					const result = await operations.remove(command.provider);
					const message = formatModelProviderRemoval(command.provider, result);
					if (result.issues.length) {
						process.stderr.write(`${message}\n`);
						process.exitCode = 1;
					} else console.log(message);
					break;
				}
			}
		} catch (error) {
			const message =
				error instanceof ModelProviderCancelled || (error instanceof Error && error.name === "AbortError")
					? "Provider operation cancelled."
					: error instanceof Error
						? error.message
						: String(error);
			process.stderr.write(`${message}\n`);
			process.exitCode = 1;
		} finally {
			auth.close();
		}
	}
}
