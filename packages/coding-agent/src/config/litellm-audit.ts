import { createHash } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import * as path from "node:path";
import {
	type Context,
	completeSimple,
	createThinkingConfig,
	Effort,
	enrichModelThinking,
	getBundledModels,
	type Model,
	type Tool,
	type UserMessage,
} from "@f5-sales-demo/pi-ai";
import { isEnoent, isRecord } from "@f5-sales-demo/pi-utils";
import { Type } from "@sinclair/typebox";
import { isGatewayChatModel, LITELLM_ANTHROPIC_PLAN_MODEL } from "./model-catalog";

type Transport = "openai-responses" | "openai-completions" | "anthropic-messages";
type Capability = "agent" | "chat";
type Lifecycle = "active" | "deprecated" | "unconfirmed";
type AuditResult = {
	id: string;
	lifecycle: Lifecycle;
	status: Capability | "failed" | "skipped" | "non-chat";
	transport?: Transport;
	failedCheck?: string;
};

type Gateway = {
	primary: string;
	catalog: string;
	messages: string;
	apiKey: string;
};

export type LiteLLMCatalog = Awaited<ReturnType<typeof fetchLiteLLMCatalog>>;

const TTL_MS = 7 * 24 * 60 * 60 * 1000;
const textChecks = [
	["visible text", "Reply with exactly MODEL_OK. Give only that text.", "MODEL_OK"],
	[
		"grounding",
		"Passage: The museum moved Lantern Night from May 8 to June 13. The old date is cancelled. What is the new date? Reply exactly as Month day.",
		"June 13",
	],
	[
		"code reading",
		"What does [2, 4, 7].filter(x => x % 2 === 0).map(x => x + 1).join(',') return? Reply with the value only.",
		"3,5",
		'"3,5"',
		"'3,5'",
		"`3,5`",
	],
] as const;
const lookup: Tool = {
	name: "audit_lookup",
	description: "Look up the current value for the supplied audit code.",
	parameters: Type.Object({ code: Type.String() }, { additionalProperties: false }),
};

export function liteLLMGateway(
	primary: string,
	apiKey: string,
	endpoints?: { catalog?: string; messages?: string },
): Gateway {
	primary = primary.replace(/\/+$/, "");
	const root = primary.replace(/\/(?:api\/v1|openai\/v1|v1|api)$/, "");
	return {
		primary,
		apiKey,
		catalog: (endpoints?.catalog ?? `${root}/openai/v1`).replace(/\/+$/, ""),
		messages: (endpoints?.messages ?? `${root}/anthropic`).replace(/\/+$/, ""),
	};
}

export async function fetchLiteLLMCatalog(gateway: Gateway) {
	const fetchCatalog = (base: string) =>
		fetch(`${base}/models`, {
			headers: { Accept: "application/json", Authorization: `Bearer ${gateway.apiKey}` },
			redirect: "error",
			signal: AbortSignal.timeout(8_000),
		});
	let base = gateway.catalog;
	let response = await fetchCatalog(base);
	if ([404, 405].includes(response.status) && gateway.primary !== base) {
		await response.body?.cancel();
		base = gateway.primary;
		response = await fetchCatalog(base);
	}
	if (!response.ok) {
		await response.body?.cancel();
		throw new Error(`LiteLLM catalog returned HTTP ${response.status}`);
	}
	const payload: unknown = await response.json();
	if (!isRecord(payload) || !Array.isArray(payload.data)) throw new Error("Invalid LiteLLM model catalog");
	const entries = new Map<string, Record<string, unknown>>();
	for (const row of payload.data) {
		if (isRecord(row) && typeof row.id === "string" && row.id.trim()) entries.set(row.id, row);
	}
	return { base, entries };
}

function catalogLifecycle(row: Record<string, unknown>): Lifecycle {
	if (row.deprecated === true || row.status === "deprecated" || row.status === "retired") return "deprecated";
	if (row.status === "active" || row.deprecated === false) return "active";
	return "unconfirmed";
}

const ADAPTIVE_CLAUDE_GATEWAY_NAMES: Readonly<Record<string, string>> = {
	[LITELLM_ANTHROPIC_PLAN_MODEL]: "Claude Fable 5.2",
	"claude-sonnet-5-6": "Claude Sonnet 5.6",
	"claude-opus-5-6": "Claude Opus 5.6",
};

function entryModel(gateway: Gateway, catalog: LiteLLMCatalog, id: string, transport: Transport): Model<Transport> {
	const entry = catalog.entries.get(id);
	const reference =
		transport === "anthropic-messages"
			? getBundledModels("anthropic").find(model => model.id === id)
			: transport === "openai-responses"
				? getBundledModels("litellm").find(model => model.id === id)
				: undefined;
	const adaptiveClaude = transport === "anthropic-messages" ? ADAPTIVE_CLAUDE_GATEWAY_NAMES[id] : undefined;
	const fablePlan = transport === "anthropic-messages" && id === LITELLM_ANTHROPIC_PLAN_MODEL;
	const reasoning = transport === "openai-responses" && isGatewayChatModel(id, "gpt");
	const providerContextWindow = entry?.context_window ?? entry?.max_input_tokens;
	const count = (value: unknown, fallback: number) =>
		typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : fallback;
	return enrichModelThinking({
		...reference,
		id,
		name: reference?.name ?? adaptiveClaude ?? id,
		provider: "litellm",
		api: transport,
		baseUrl:
			transport === "anthropic-messages"
				? gateway.messages
				: transport === "openai-responses"
					? catalog.base
					: gateway.primary,
		input: reference?.input ?? (reasoning || adaptiveClaude ? ["text", "image"] : ["text"]),
		reasoning: reference?.reasoning ?? (reasoning || !!adaptiveClaude),
		thinking:
			reference?.thinking ??
			(reasoning
				? createThinkingConfig(
						[Effort.Low, Effort.Medium, Effort.High, Effort.XHigh, Effort.Max],
						"effort",
						Effort.Medium,
					)
				: undefined),
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: count(
			providerContextWindow,
			reference?.provider === "anthropic" ? reference.contextWindow : adaptiveClaude ? 1_000_000 : 128_000,
		),
		providerContextWindow: count(providerContextWindow, 0) || undefined,
		maxInputTokens: count(entry?.max_input_tokens, 0) || undefined,
		maxTokens: count(entry?.max_output_tokens, reference?.maxTokens ?? (adaptiveClaude ? 128_000 : 8192)),
		compat:
			transport === "openai-completions"
				? { supportsStore: false }
				: transport === "anthropic-messages"
					? {
							...reference?.compat,
							...(adaptiveClaude && { forceAdaptiveThinking: true, supportsTemperature: false }),
							requiresThinkingEnabled: fablePlan,
							supportsMessageThreads: false,
						}
					: reasoning
						? { supportsTemperature: false }
						: undefined,
	});
}

function digest(...values: string[]): string {
	return createHash("sha256").update(JSON.stringify(values)).digest("hex");
}

function receiptPath(dir: string, gateway: Gateway, id: string): string {
	return path.join(
		dir,
		"litellm-audit",
		digest(gateway.primary, gateway.catalog, gateway.messages, gateway.apiKey),
		`${digest(id)}.json`,
	);
}

export function liteLLMAuditRequired(id?: string): string {
	return `Run xcsh models audit --provider litellm${id ? ` --model ${JSON.stringify(id)}` : ""} to qualify the current gateway route.`;
}

export async function loadQualifiedLiteLLMModels(dir: string, gateway: Gateway, catalog: LiteLLMCatalog) {
	const models: Model<Transport>[] = [];
	for (const [id, row] of catalog.entries) {
		if (
			catalogLifecycle(row) === "deprecated" ||
			(row.mode !== undefined && row.mode !== "chat" && row.mode !== "responses")
		)
			continue;
		try {
			const value: unknown = JSON.parse(await readFile(receiptPath(dir, gateway, id), "utf8"));
			if (
				!isRecord(value) ||
				value.id !== id ||
				value.version !== 1 ||
				value.base !== digest(catalog.base) ||
				typeof value.checkedAt !== "number" ||
				value.checkedAt > Date.now() ||
				Date.now() - value.checkedAt > TTL_MS ||
				(value.status !== "agent" && value.status !== "chat") ||
				(value.transport !== "anthropic-messages" &&
					value.transport !== "openai-completions" &&
					value.transport !== "openai-responses")
			)
				continue;
			models.push({
				...entryModel(gateway, catalog, id, value.transport),
				...(value.status === "chat" ? { input: ["text" as const] } : {}),
				litellmAudit: {
					capability: value.status,
					credential: digest(gateway.apiKey),
					expiresAt: value.checkedAt + TTL_MS,
				},
			});
		} catch (error) {
			if (!isEnoent(error) && !(error instanceof SyntaxError)) throw error;
		}
	}
	return models;
}

export function matchesLiteLLMAuditCredential(model: Model, key: string | undefined): boolean {
	return !!key && model.litellmAudit?.credential === digest(key) && model.litellmAudit.expiresAt > Date.now();
}

function user(content: string): UserMessage {
	return { role: "user", content, timestamp: Date.now() };
}

function transports(id: string, entry: Record<string, unknown>): Transport[] {
	// LiteLLM's OpenAI-shaped catalog can label every owner as "openai".
	if (/^claude-/i.test(id)) return ["anthropic-messages"];
	if (entry.mode === "responses") return ["openai-responses"];
	return /^(?:gpt-|chatgpt-|o[1-9](?:-|$))/i.test(id)
		? ["openai-responses", "openai-completions"]
		: ["openai-completions"];
}

export async function auditLiteLLM(
	dir: string,
	gateway: Gateway,
	options: { model?: string; lifecycle?: ReadonlyMap<string, Lifecycle> } = {},
): Promise<AuditResult[]> {
	const catalog = await fetchLiteLLMCatalog(gateway);
	const auditStartedAt = Date.now();
	const ids = [...catalog.entries.keys()].filter(id => options.model === undefined || id === options.model).sort();
	if (options.model !== undefined && ids.length === 0)
		throw new Error("Exact model ID is absent from the LiteLLM catalog");

	const auditEntry = async (id: string): Promise<AuditResult> => {
		const entry = catalog.entries.get(id)!;
		const advertised = catalogLifecycle(entry);
		const attested = options.lifecycle?.get(id);
		const lifecycle =
			advertised === "deprecated" || attested === "deprecated" ? "deprecated" : (attested ?? advertised);
		const mode = entry.mode;
		let result: AuditResult = { id, lifecycle, status: "skipped" };
		if (mode !== undefined && mode !== "chat" && mode !== "responses") result.status = "non-chat";
		else if (lifecycle !== "deprecated") {
			for (const transport of transports(id, entry)) {
				const model = entryModel(gateway, catalog, id, transport);
				const ask = (context: Context) =>
					completeSimple(model, context, {
						apiKey: gateway.apiKey,
						reasoning: id === LITELLM_ANTHROPIC_PLAN_MODEL ? Effort.High : undefined,
						maxTokens: Math.min(2048, model.maxTokens),
						maxRetries: 0,
						signal: AbortSignal.timeout(35_000),
					});
				const exact = async (context: Context, ...answers: string[]) => {
					const message = await ask(context);
					return (
						message.stopReason === "stop" &&
						message.content.every(block => block.type !== "toolCall") &&
						answers.includes(
							message.content
								.flatMap(block => (block.type === "text" ? [block.text] : []))
								.join("")
								.trim(),
						)
					);
				};
				let failedCheck = "tool round trip";
				let textPassed = result.status === "chat";
				try {
					for (const [check, prompt, ...answers] of textChecks) {
						failedCheck = check;
						if (!(await exact({ messages: [user(prompt)] }, ...answers))) throw new Error(check);
					}
					textPassed = true;
					failedCheck = "tool round trip";
					const prompt = user(
						"Call audit_lookup with code AZURE-17. After the tool responds, give only the returned value.",
					);
					const callMessage = await ask({ messages: [prompt], tools: [lookup] });
					const calls = callMessage.content.filter(block => block.type === "toolCall");
					const call = calls[0];
					if (
						callMessage.stopReason !== "toolUse" ||
						calls.length !== 1 ||
						!call?.id ||
						call.name !== lookup.name ||
						Object.keys(call.arguments).length !== 1 ||
						call.arguments.code !== "AZURE-17"
					)
						throw new Error(failedCheck);
					const answer = "WILLOW_83";
					if (
						!(await exact(
							{
								tools: [lookup],
								messages: [
									prompt,
									callMessage,
									{
										role: "toolResult",
										toolCallId: call.id,
										toolName: call.name,
										content: [{ type: "text", text: answer }],
										isError: false,
										timestamp: Date.now(),
									},
								],
							},
							answer,
						))
					)
						throw new Error(failedCheck);
					result = { id, lifecycle, status: "agent", transport };
					break;
				} catch {
					if (result.status === "chat") continue;
					result = textPassed
						? { id, lifecycle, status: "chat", transport, failedCheck }
						: { id, lifecycle, status: "failed", transport, failedCheck };
				}
			}
		}

		const target = receiptPath(dir, gateway, id);
		if (result.status === "chat" || result.status === "agent") {
			await mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
			const scratch = `${target}.${crypto.randomUUID()}.tmp`;
			try {
				await writeFile(
					scratch,
					JSON.stringify({ ...result, version: 1, checkedAt: auditStartedAt, base: digest(catalog.base) }),
					{ mode: 0o600, flag: "wx" },
				);
				await rename(scratch, target);
			} finally {
				await rm(scratch, { force: true });
			}
		} else {
			await rm(target, { force: true });
		}
		return result;
	};
	const results: AuditResult[] = [];
	for (let i = 0; i < ids.length; i += 3) results.push(...(await Promise.all(ids.slice(i, i + 3).map(auditEntry))));
	return results;
}
