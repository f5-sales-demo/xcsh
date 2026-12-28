import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type {
	AgentTool,
	AgentToolContext,
	AgentToolResult,
	AgentToolUpdateCallback,
} from "@f5-sales-demo/pi-agent-core";
import type { Component } from "@f5-sales-demo/pi-tui";
import { ImageProtocol, TERMINAL, Text } from "@f5-sales-demo/pi-tui";
import { $env, getProjectDir, isEnoent, prompt } from "@f5-sales-demo/pi-utils";
import { Type } from "@sinclair/typebox";
import { Settings } from "../config/settings";
import { type BashResult, executeBash } from "../exec/bash-executor";
import type { RenderResultOptions } from "../extensibility/custom-tools/types";
import { resolveLocalRoot } from "../internal-urls/local-protocol";
import { truncateToVisualLines } from "../modes/components/visual-truncate";
import type { Theme } from "../modes/theme/theme";
import bashDescription from "../prompts/tools/bash.md" with { type: "text" };
import { type ContainmentFence, containmentStatus, fenceVerdict, seatbeltFenceVerdict } from "../sandbox/containment";
import { isRemoteAsk } from "../sandbox/remote-permissions";
import {
	resolveSessionFence,
	SANDBOX_CHECK_NAMED_SIBLING_ENV,
	SANDBOX_CHECK_NAMED_SIBLING_EXPECTATION_ENV,
	SANDBOX_OPERATOR_HOME_ENV,
	SANDBOX_SESSION_ROOT_ENV,
	sandboxCheckSiblingRoot,
} from "../sandbox/session-fence";
import { SECRET_ENV_PATTERNS, type SecretObfuscator } from "../secrets";
import { captureContextExecution, isCurrentXcshExecution } from "../services/context-execution";
import { DEFAULT_MAX_BYTES, TailBuffer } from "../session/streaming-output";
import { renderStatusLine } from "../tui";
import { CachedOutputBlock } from "../tui/output-block";
import { getImageLineMask } from "../utils/image-passthrough";
import type { ToolSession } from ".";
import { findXcshHelpRoutes } from "./bash-cli-help";
import { type BashInteractiveResult, runInteractiveBashPty } from "./bash-interactive";
import { checkBashInterception } from "./bash-interceptor";
import { applyHeadTail, isAcceptedBashExitCode } from "./bash-normalize";
import { expandInternalUrls, type InternalUrlExpansionOptions } from "./bash-skill-urls";
import {
	type CommandExecutionContext,
	type CommandExecutionDetails,
	commandAbortReason,
	commandExecution,
} from "./execution-metadata";
import { formatStyledTruncationWarning, type OutputMeta } from "./output-meta";
import { resolveToCwd } from "./path-utils";
import { formatToolWorkingDirectory, replaceTabs, truncateToWidth } from "./render-utils";
import { startResumableTerminal, type TerminalDetails } from "./resumable-terminal";
import { ToolAbortError, ToolError } from "./tool-errors";
import { toolResult } from "./tool-result";
import { clampTimeout } from "./tool-timeouts";

// Module-level obfuscator reference for the renderer (set by BashTool constructor).
let _sessionObfuscator: SecretObfuscator | undefined;

/**
 * Where each session's containment boundary is anchored, captured once and never moved by the model.
 *
 * Keyed on the session object because the tool is built by a factory, so an instance field would reset
 * whenever a new `BashTool` is made. Weak so a finished session is collectable.
 */
const FENCE_ANCHORS = new WeakMap<object, { root: string; project: string }>();

export const BASH_DEFAULT_PREVIEW_LINES = 10;

const BASH_ENV_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;
const DEFAULT_AUTO_BACKGROUND_THRESHOLD_MS = 60_000;

const bashSchemaBase = Type.Object({
	command: Type.String({ description: "Command to execute" }),
	expand_urls: Type.Optional(
		Type.Boolean({
			description: "Expand whole-word internal URLs to filesystem paths before execution (default: true)",
			default: true,
		}),
	),
	description: Type.Optional(
		Type.String({
			description:
				"Human-readable description of what this command does (e.g. 'Install dependencies', 'Run test suite')",
		}),
	),
	env: Type.Optional(
		Type.Record(Type.String({ pattern: BASH_ENV_NAME_PATTERN.source }), Type.String(), {
			description:
				"Additional environment variables passed to the command and rendered inline as shell assignments; prefer this for multiline or quote-heavy content",
		}),
	),
	expected_exit_codes: Type.Optional(
		Type.Array(Type.Integer({ minimum: 0, maximum: 255 }), {
			maxItems: 256,
			description:
				"Additional successful final exit codes. Exit 0 is always accepted. Use [1] for valid diff differences.",
		}),
	),
	timeout: Type.Optional(Type.Number({ description: "Timeout in seconds (default: 300)" })),
	cwd: Type.Optional(Type.String({ description: "Working directory (default: cwd)" })),
	head: Type.Optional(Type.Number({ description: "Return only first N lines of output" })),
	tail: Type.Optional(Type.Number({ description: "Return only last N lines of output" })),
	pty: Type.Optional(
		Type.Boolean({
			description: "Run in PTY mode when command needs a real terminal (e.g. sudo/ssh/top/less); default: false",
		}),
	),
});

const bashSchemaWithAsync = Type.Object({
	...bashSchemaBase.properties,
	yield_time_ms: Type.Optional(
		Type.Integer({
			minimum: 1,
			maximum: 30_000,
			description:
				"Start a resumable PTY and wait up to this many milliseconds. Use write_stdin with the returned session_id.",
		}),
	),
	async: Type.Optional(
		Type.Boolean({
			description: "Run in background; returns immediately with a job ID. Result delivered as follow-up.",
		}),
	),
});

type BashToolSchema = typeof bashSchemaBase | typeof bashSchemaWithAsync;

export interface BashToolInput {
	command: string;
	expected_exit_codes?: number[];
	expand_urls?: boolean;
	description?: string;
	env?: Record<string, string>;
	timeout?: number;
	cwd?: string;
	head?: number;
	tail?: number;
	async?: boolean;
	pty?: boolean;
	yield_time_ms?: number;
}

export function bashHelpPresentation(routes: unknown) {
	if (
		!Array.isArray(routes) ||
		!routes.length ||
		!routes.every(
			(route): route is string =>
				typeof route === "string" && /^xcsh:\/\/cli\/(?:[a-z0-9-]+(?:\/[a-z0-9-]+)*)?$/.test(route),
		)
	)
		return undefined;
	return {
		title: "Built-in help",
		summary: ["No shell command ran. Open these read-only help routes with read.", ...routes],
	};
}

export interface BashToolDetails {
	/** Read-only help guidance. No shell command was started. */
	helpRoutes?: readonly string[];
	/** Incremental output for this update only; absent from completed results. */
	outputDelta?: string;
	terminal?: TerminalDetails;
	execution?: CommandExecutionDetails;
	meta?: OutputMeta;
	timeoutSeconds?: number;
	async?: {
		state: "running" | "completed" | "failed";
		jobId: string;
		type: "bash";
	};
}

export interface BashToolOptions {}

type ManagedBashJobCompletion =
	| {
			kind: "completed";
			result: AgentToolResult<BashToolDetails>;
	  }
	| {
			kind: "failed";
			error: unknown;
	  };

interface ManagedBashJobHandle {
	jobId: string;
	label: string;
	completion: Promise<ManagedBashJobCompletion>;
	getLatestText: () => string;
	setBackgrounded: (backgrounded: boolean) => void;
}

function normalizeResultOutput(result: BashResult | BashInteractiveResult): string {
	return result.output || "";
}

/**
 * A working directory has to exist and be a directory. Shared by both call sites so the session's cwd
 * and the `cwd` argument report the same way, and so the message names the path rather than describing
 * an internal invariant.
 */
async function assertUsableDirectory(dir: string): Promise<void> {
	let stat: fs.Stats;
	try {
		stat = await fs.promises.stat(dir);
	} catch (err) {
		if (isEnoent(err)) throw new ToolError(`Working directory does not exist: ${dir}`);
		throw err;
	}
	if (!stat.isDirectory()) throw new ToolError(`Working directory is not a directory: ${dir}`);
}

/**
 * The fence as the `ReadBoundary` the internal-URL expander wants.
 *
 * A two-method shim rather than a shared interface: the expander only ever asks about reads, and giving
 * it the whole fence would invite it to grow a second opinion about writes. `undefined` in means
 * isolation is off, which the expander already treats as "do not check".
 */
export function readBoundaryFor(fence: ContainmentFence | undefined, cwd: string) {
	if (!fence) return undefined;
	return { cwd, isAllowed: (candidate: string) => fenceVerdict(fence, candidate, "read") === "allow" };
}

function isInteractiveResult(result: BashResult | BashInteractiveResult): result is BashInteractiveResult {
	return "timedOut" in result;
}

function normalizeBashEnv(env: Record<string, string> | undefined): Record<string, string> | undefined {
	if (!env || Object.keys(env).length === 0) return undefined;
	const normalized: Record<string, string> = {};
	for (const [key, value] of Object.entries(env)) {
		if (!BASH_ENV_NAME_PATTERN.test(key)) {
			throw new ToolError(`Invalid bash env name: ${key}`);
		}
		normalized[key] = value;
	}
	return normalized;
}

/** Canonical context resolved by the unfenced host before a child inherits the live profile. */
async function canonicalizeSandboxContextPath(input: string): Promise<string> {
	try {
		return await fs.promises.realpath(input);
	} catch {
		// The fence builder already handles an unavailable home conservatively. Keep ordinary bash calls
		// working in that case; the diagnostic will report the path-specific failure if it is invoked.
		return input;
	}
}

function invokesSandboxCheck(command: string): boolean {
	return /(?:xcsh(?:-[a-z0-9-]+)?|cli\.ts)["']?\s+["']?sandbox["']?\s+["']?check["']?(?:\s|$)/iu.test(command);
}

function escapeBashEnvValueForDisplay(value: string): string {
	return value
		.replaceAll("\\", "\\\\")
		.replaceAll("\n", "\\n")
		.replaceAll("\r", "\\r")
		.replaceAll("\t", "\\t")
		.replaceAll('"', '\\"')
		.replaceAll("$", "\\$")
		.replaceAll("`", "\\`");
}

function formatBashEnvAssignments(
	env: Record<string, string> | undefined,
	obfuscator?: import("../secrets/obfuscator").SecretObfuscator,
): string {
	if (!env || Object.keys(env).length === 0) return "";
	return Object.entries(env)
		.sort(([a], [b]) => a.localeCompare(b))
		.map(([key, value]) => {
			// Mask if name matches hardcoded patterns OR if the obfuscator recognizes the value as a secret.
			const isSensitiveName = SECRET_ENV_PATTERNS.test(key);
			const isSensitiveValue = obfuscator?.hasSecrets() && obfuscator.obfuscate(value) !== value;
			const display = isSensitiveName || isSensitiveValue ? "***" : escapeBashEnvValueForDisplay(value);
			return `${key}="${display}"`;
		})
		.join(" ");
}

function unescapePartialJsonString(value: string): string {
	let output = "";
	for (let index = 0; index < value.length; index += 1) {
		const char = value[index];
		if (char !== "\\") {
			output += char;
			continue;
		}
		const next = value[index + 1];
		if (!next) {
			output += "\\";
			break;
		}
		index += 1;
		switch (next) {
			case '"':
				output += '"';
				break;
			case "\\":
				output += "\\";
				break;
			case "/":
				output += "/";
				break;
			case "b":
				output += "\b";
				break;
			case "f":
				output += "\f";
				break;
			case "n":
				output += "\n";
				break;
			case "r":
				output += "\r";
				break;
			case "t":
				output += "\t";
				break;
			case "u": {
				const hex = value.slice(index + 1, index + 5);
				if (/^[0-9a-fA-F]{4}$/u.test(hex)) {
					output += String.fromCharCode(Number.parseInt(hex, 16));
					index += 4;
				} else {
					output += "\\u";
				}
				break;
			}
			default:
				output += next;
		}
	}
	return output;
}

function extractPartialBashEnv(partialJson: string | undefined): Record<string, string> | undefined {
	if (!partialJson) return undefined;
	const envStart = partialJson.search(/"env"\s*:\s*\{/u);
	if (envStart === -1) return undefined;
	const objectStart = partialJson.indexOf("{", envStart);
	if (objectStart === -1) return undefined;
	const envBody = partialJson.slice(objectStart + 1);
	const env: Record<string, string> = {};
	const matcher = /"([A-Za-z_][A-Za-z0-9_]*)"\s*:\s*"((?:\\.|[^"\\])*)(?:"|$)/gu;
	for (const match of envBody.matchAll(matcher)) {
		env[match[1]!] = unescapePartialJsonString(match[2]!);
	}
	return Object.keys(env).length > 0 ? env : undefined;
}

function getBashEnvForDisplay(args: BashRenderArgs): Record<string, string> | undefined {
	// During streaming, partial-json parsing often does not surface env values until the object closes.
	// Recover them from the raw JSON buffer so the pending bash preview can show `NAME="..." cmd` immediately,
	// instead of rendering only the command and making the env assignment appear at the very end.
	const partialEnv = extractPartialBashEnv(args.__partialJson);
	if (partialEnv && args.env) return { ...partialEnv, ...args.env };
	return args.env ?? partialEnv;
}
/**
 * Bash tool implementation.
 *
 * Executes bash commands with optional timeout and working directory.
 */
export class BashTool implements AgentTool<BashToolSchema, BashToolDetails> {
	readonly name = "bash";
	readonly label = "Bash";
	readonly executionKind = "command" as const;
	readonly description: string;
	readonly parameters: BashToolSchema;
	readonly concurrency = "exclusive";
	readonly strict = true;
	readonly #asyncEnabled: boolean;
	readonly #autoBackgroundEnabled: boolean;
	readonly #autoBackgroundThresholdMs: number;

	constructor(private readonly session: ToolSession) {
		_sessionObfuscator = session.obfuscator;
		this.#asyncEnabled = this.session.settings.get("async.enabled");
		this.#autoBackgroundEnabled = this.session.settings.get("bash.autoBackground.enabled");
		this.#autoBackgroundThresholdMs = Math.max(
			0,
			Math.floor(
				this.session.settings.get("bash.autoBackground.thresholdMs") ?? DEFAULT_AUTO_BACKGROUND_THRESHOLD_MS,
			),
		);
		this.parameters = this.#asyncEnabled ? bashSchemaWithAsync : bashSchemaBase;
		this.description = prompt.render(bashDescription, {
			asyncEnabled: this.#asyncEnabled,
			autoBackgroundEnabled: this.#autoBackgroundEnabled,
			autoBackgroundThresholdSeconds: Math.max(0, Math.floor(this.#autoBackgroundThresholdMs / 1000)),
			hasAstGrep: this.session.settings.get("astGrep.enabled"),
			hasAstEdit: this.session.settings.get("astEdit.enabled"),
			hasGrep: this.session.settings.get("grep.enabled"),
			hasFind: this.session.settings.get("find.enabled"),
		});
	}

	#formatResultOutput(result: BashResult | BashInteractiveResult, headLines?: number, tailLines?: number): string {
		let outputText = normalizeResultOutput(result);
		const headTailResult = applyHeadTail(outputText, headLines, tailLines);
		if (headTailResult.applied) {
			outputText = headTailResult.text;
		}
		if (!outputText) {
			outputText = "(no output)";
		}
		return outputText;
	}

	#buildResultText(
		result: BashResult | BashInteractiveResult,
		timeoutSec: number,
		outputText: string,
		details: BashToolDetails,
		aborted = false,
	): string {
		if (result.cancelled) {
			const message = normalizeResultOutput(result) || "Command aborted";
			if (aborted) throw new ToolAbortError(message, { ...details });
			throw new ToolError(message, undefined, { ...details });
		}
		if (isInteractiveResult(result) && result.timedOut) {
			throw new ToolError(
				normalizeResultOutput(result) || `Command timed out after ${timeoutSec} seconds`,
				undefined,
				{ ...details },
			);
		}
		if (result.exitCode === undefined) {
			throw new ToolError(`${outputText}\n\nCommand failed: missing exit status`, undefined, { ...details });
		}
		if (details.execution?.status === "failed") {
			throw new ToolError(`${outputText}\n\nCommand exited with code ${result.exitCode}`, undefined, { ...details });
		}
		return outputText;
	}

	#buildCompletedResult(
		result: BashResult | BashInteractiveResult,
		timeoutSec: number,
		execution: CommandExecutionContext,
		expectedExitCodes: readonly number[],
		headLines?: number,
		tailLines?: number,
		signal?: AbortSignal,
	): AgentToolResult<BashToolDetails> {
		const outputText = this.#formatResultOutput(result, headLines, tailLines);
		let terminationReason: BashResult["terminationReason"];
		if (result.cancelled) {
			terminationReason =
				("terminationReason" in result ? result.terminationReason : undefined) ?? commandAbortReason(signal);
		}
		if (isInteractiveResult(result) && result.timedOut) terminationReason = "timeout";
		const details: BashToolDetails = {
			timeoutSeconds: timeoutSec,
			execution: commandExecution(execution, normalizeResultOutput(result), {
				exitCode: result.exitCode,
				terminationReason,
				failed:
					result.cancelled ||
					(isInteractiveResult(result) && result.timedOut) ||
					!isAcceptedBashExitCode(result.exitCode, expectedExitCodes),
			}),
		};
		this.#buildResultText(result, timeoutSec, outputText, details, signal?.aborted);
		const text =
			result.exitCode === 0 ? outputText : `${outputText}\n\nCommand exited with expected code ${result.exitCode}.`;
		return toolResult(details).text(text).truncationFromSummary(result, { direction: "tail" }).done();
	}

	#buildBackgroundStartResult(
		jobId: string,
		label: string,
		previewText: string,
		timeoutSec: number,
		execution: CommandExecutionContext,
	): AgentToolResult<BashToolDetails> {
		const details: BashToolDetails = {
			execution: commandExecution(execution, previewText),
			timeoutSeconds: timeoutSec,
			async: { state: "running", jobId, type: "bash" },
		};
		const lines: string[] = [];
		const trimmedPreview = previewText.trimEnd();
		if (trimmedPreview.length > 0) {
			lines.push(trimmedPreview, "");
		}
		lines.push(`Background job ${jobId} started: ${label}`);
		lines.push("Result will be delivered automatically when complete.");
		lines.push(`Use \`poll\`, \`read jobs://${jobId}\`, or \`cancel_job\` if needed.`);
		return {
			content: [{ type: "text", text: lines.join("\n") }],
			details,
		};
	}

	#extractTextResult(result: AgentToolResult<BashToolDetails>): string {
		return result.content.find(block => block.type === "text")?.text ?? "";
	}

	#executionError(
		error: unknown,
		execution: CommandExecutionContext,
		output: string,
		mask?: (text: string) => string,
	): ToolError | ToolAbortError {
		if ((error instanceof ToolError || error instanceof ToolAbortError) && error.result.details?.execution)
			return error;
		const original = error instanceof Error ? error.message : String(error);
		const message = mask ? mask(original) : original;
		const details = {
			execution: commandExecution(execution, mask ? mask(output) : output, { exitCode: undefined, failed: true }),
		};
		return error instanceof ToolAbortError
			? new ToolAbortError(message, details)
			: new ToolError(message, undefined, details);
	}

	#startManagedBashJob(options: {
		execution: CommandExecutionContext;
		command: string;
		commandCwd: string;
		timeoutMs: number;
		timeoutSec: number;
		expectedExitCodes: readonly number[];
		headLines?: number;
		tailLines?: number;
		resolvedEnv?: Record<string, string>;
		maskSecrets?: (text: string) => string;
		onUpdate?: AgentToolUpdateCallback<BashToolDetails>;
		startBackgrounded: boolean;
	}): ManagedBashJobHandle {
		const manager = this.session.asyncJobManager;
		if (!manager) {
			throw new ToolError("Background job manager unavailable for this session.");
		}

		const label = options.command.length > 120 ? `${options.command.slice(0, 117)}...` : options.command;
		let latestText = "";
		let backgrounded = options.startBackgrounded;
		const completion = Promise.withResolvers<ManagedBashJobCompletion>();

		const jobId = manager.register(
			"bash",
			label,
			async ({ jobId, signal: runSignal, reportProgress }) => {
				const { path: artifactPath, id: artifactId } = (await this.session.allocateOutputArtifact?.("bash")) ?? {};
				const tailBuffer = new TailBuffer(DEFAULT_MAX_BYTES);
				try {
					const result = await executeBash(options.command, {
						cwd: options.commandCwd,
						sessionKey: `${this.session.getSessionId?.() ?? ""}:async:${jobId}`,
						timeout: options.timeoutMs,
						signal: runSignal,
						env: options.resolvedEnv,
						artifactPath,
						artifactId,
						maskSecrets: options.maskSecrets,
						fence: this.#containmentFence(),
						onChunk: chunk => {
							tailBuffer.append(chunk);
							const preview = options.maskSecrets ? options.maskSecrets(tailBuffer.text()) : tailBuffer.text();
							latestText = preview;
							void reportProgress(latestText, {
								execution: commandExecution(options.execution, preview),
								outputDelta: options.maskSecrets ? options.maskSecrets(chunk) : chunk,
								async: { state: "running", jobId, type: "bash" },
							});
						},
					});
					const finalResult = this.#buildCompletedResult(
						result,
						options.timeoutSec,
						options.execution,
						options.expectedExitCodes,
						options.headLines,
						options.tailLines,
						runSignal,
					);
					const finalText = this.#extractTextResult(finalResult);
					latestText = finalText;
					completion.resolve({ kind: "completed", result: finalResult });
					await reportProgress(finalText, {
						...finalResult.details,
						async: { state: "completed", jobId, type: "bash" },
					});
					return finalText;
				} catch (error) {
					const failure = this.#executionError(error, options.execution, tailBuffer.text(), options.maskSecrets);
					latestText = failure.message;
					completion.resolve({ kind: "failed", error: failure });
					await reportProgress(failure.message, {
						...failure.result.details,
						async: { state: "failed", jobId, type: "bash" },
					});
					throw failure;
				}
			},
			{
				onProgress: async (text, details) => {
					latestText = text;
					await options.onUpdate?.({
						content: [{ type: "text", text }],
						details: backgrounded ? ((details ?? {}) as BashToolDetails) : { ...details, async: undefined },
					});
				},
			},
		);

		return {
			jobId,
			label,
			completion: completion.promise,
			getLatestText: () => latestText,
			setBackgrounded: (nextBackgrounded: boolean) => {
				backgrounded = nextBackgrounded;
			},
		};
	}

	async #waitForManagedBashJob(
		job: ManagedBashJobHandle,
		thresholdMs: number,
		signal?: AbortSignal,
	): Promise<ManagedBashJobCompletion | { kind: "running" } | { kind: "aborted" }> {
		if (signal?.aborted) {
			return { kind: "aborted" };
		}

		const waiters: Array<Promise<ManagedBashJobCompletion | { kind: "running" } | { kind: "aborted" }>> = [
			job.completion,
			Bun.sleep(thresholdMs).then(() => ({ kind: "running" as const })),
		];

		if (!signal) {
			return await Promise.race(waiters);
		}

		const { promise: abortedPromise, resolve: resolveAborted } = Promise.withResolvers<{ kind: "aborted" }>();
		const onAbort = () => resolveAborted({ kind: "aborted" });
		signal.addEventListener("abort", onAbort, { once: true });
		waiters.push(abortedPromise);
		try {
			return await Promise.race(waiters);
		} finally {
			signal.removeEventListener("abort", onAbort);
		}
	}

	#resolveAutoBackgroundWaitMs(timeoutMs: number): number {
		if (this.#autoBackgroundThresholdMs <= 0) return 0;
		const timeoutBufferMs = 1_000;
		return Math.max(0, Math.min(this.#autoBackgroundThresholdMs, timeoutMs - timeoutBufferMs));
	}

	/**
	 * Where this session's boundary is anchored.
	 *
	 * **Not a command's final PWD.** Every model tool call starts from `session.cwd` and a command-local
	 * `cd` is discarded when that call ends (#2724). Before that reset existed, writing the final PWD
	 * back into `session.cwd` also moved this fence: after `cd /usr`, the next boundary was rooted at
	 * `/usr` and could no longer protect a workspace under `/work` (#2589).
	 *
	 * The anchor remains captured once per session as a defensive invariant and never follows the shell.
	 * It is keyed on the session object rather than held on this instance because the tool is built by a factory
	 * (`bash: s => new BashTool(s)`) and must not depend on how long an instance happens to live.
	 *
	 * An *operator* moving the project — startup, or the slash command that calls `setProjectDir` — does
	 * re-anchor it. That asymmetry is the point: the operator may move the boundary, the model may not.
	 *
	 * The anchor matters more since #2624, not less: the read/write tools now consult this same
	 * allow-by-default fence, which loses a deny when its root moves. The deny-by-default policy they
	 * used to have would have granted nothing new on a relocation and so masked the problem there.
	 * `sandbox-guard` still resolves from `ctx.cwd` rather than the anchor, because a tool call names its
	 * own paths and has no persistent shell to relocate.
	 */
	#containmentRoot(): string {
		const project = getProjectDir();
		const anchor = FENCE_ANCHORS.get(this.session);
		if (anchor === undefined) {
			FENCE_ANCHORS.set(this.session, { root: this.session.cwd, project });
			return this.session.cwd;
		}
		if (anchor.project !== project) {
			// The operator moved the project. This is an explicit boundary relocation, unlike a model's
			// command-local `cd`.
			FENCE_ANCHORS.set(this.session, { root: project, project });
			return project;
		}
		return anchor.root;
	}

	/**
	 * The fence for this invocation, or undefined when isolation is off.
	 *
	 * Built here rather than in the executor because `executeBash` is shared: user-typed `!cmd` and
	 * RPC `bash` reach it too, and the same brush-core runs credential helpers and the interactive
	 * `xcsh shell`. Only the model's tool call is fenced (#2554).
	 */
	#containmentFence(root = this.#containmentRoot()) {
		const artifactsDir = this.session.getArtifactsDir?.();
		const extras = { extraRoots: artifactsDir ? [artifactsDir] : [] };
		if (this.session.getTenantFilesystemFence) return this.session.getTenantFilesystemFence(extras);
		// One resolver, shared with `sandbox-guard` and the internal-URL check, so the pre-check and the
		// kernel cannot be looking at different boundaries (#2624).
		return resolveSessionFence(root, this.session.settings, extras);
	}

	async execute(
		_toolCallId: string,
		{
			command: rawCommand,
			expand_urls: expandUrls = true,
			env: rawEnv,
			expected_exit_codes: rawExpectedExitCodes = [],
			timeout: rawTimeout = 300,
			cwd,
			head,
			tail,
			async: asyncRequested = false,
			pty = false,
			yield_time_ms: yieldMs,
		}: BashToolInput,
		signal?: AbortSignal,
		onUpdate?: AgentToolUpdateCallback<BashToolDetails>,
		ctx?: AgentToolContext,
	): Promise<AgentToolResult<BashToolDetails>> {
		const helpRoutes = findXcshHelpRoutes(rawCommand);
		if (helpRoutes.length) {
			return {
				content: [
					{
						type: "text",
						text: `xcsh help is available through read. No shell command ran. Read ${helpRoutes.join(", ")}.`,
					},
				],
				details: { helpRoutes },
			};
		}
		let command = rawCommand;
		const requestedEnv = normalizeBashEnv(rawEnv);
		const expectedExitCodes = [...rawExpectedExitCodes];

		// Extract leading `cd <path> && ...` into cwd when the model ignores the cwd parameter.
		if (!cwd) {
			const cdMatch = command.match(/^cd\s+((?:[^&\\]|\\.)+?)\s*&&\s*/);
			if (cdMatch) {
				cwd = cdMatch[1].trim().replace(/^["']|["']$/g, "");
				command = command.slice(cdMatch[0].length);
			}
		}
		if (asyncRequested && !this.#asyncEnabled) {
			throw new ToolError("Async bash execution is disabled. Enable async.enabled to use async mode.");
		}

		if (yieldMs !== undefined) {
			if (!this.session.settings.get("async.enabled") || $env.PI_NO_PTY === "1")
				throw new ToolError("Resumable terminals require async.enabled and PTY support.");
			if (!Number.isInteger(yieldMs) || yieldMs < 1 || yieldMs > 30_000)
				throw new ToolError("yield_time_ms must be between 1 and 30000.");
			if (asyncRequested || head !== undefined || tail !== undefined)
				throw new ToolError("Use yield_time_ms without async, head, or tail.");
		}

		// Only apply explicit head/tail params from tool input.
		const headLines = head;
		const tailLines = tail;

		// Check interception if enabled and available tools are known
		if (this.session.settings.get("bashInterceptor.enabled")) {
			const rules = this.session.settings.getBashInterceptorRules();
			const interception = checkBashInterception(command, ctx?.toolNames ?? [], rules);
			if (interception.block) {
				throw new ToolError(interception.message ?? "Command blocked");
			}
		}

		// The session's own working directory, checked before anything reasons about a boundary anchored
		// on it. `resolveSessionFence` below builds a `ContainmentFence`, which refuses to build on a
		// workspace it cannot canonicalise — deliberately, since rules on an unresolved path would grant
		// nothing while looking like they enforce. That throw used to surface here instead of the cwd
		// error, so a mistyped directory reported "sandbox containment: cannot canonicalise the session
		// workspace …" rather than naming the directory (#2624). The invariant is right; it just must not
		// be the first thing a caller hears about a path that plainly does not exist.
		//
		// Only `session.cwd` is checked here. The `cwd` *argument* can carry an internal URL that has not
		// been expanded yet, so it keeps its own check below, after expansion.
		await assertUsableDirectory(this.session.cwd);

		// Built ONCE per invocation and shared with the executor below. Two calls meant two builds on the
		// session's first command — the resolver caches per configuration, and these two asked for
		// different configurations — which doubled a cost that lands as user-visible latency. Sharing is
		// also the more correct answer: the internal-URL check and the shell are then reasoning about the
		// same boundary rather than two that merely agree today.
		const containmentRoot = this.#containmentRoot();
		const fence = this.#containmentFence(containmentRoot);
		if (
			this.session.getTenantFilesystemFence &&
			fence?.deny.length &&
			!containmentStatus(true, process.platform, undefined, fence).osEnforced
		) {
			throw new ToolError("The native shell backend cannot enforce this tenant's sibling directory boundary.");
		}
		const sandboxCheckInvocation = fence !== undefined && invokesSandboxCheck(command);
		// A nested `xcsh sandbox check` must exercise the grants of this exact live profile. Seatbelt and
		// Landlock restrictions compose and cannot be relaxed by its subprocess, so the diagnostic needs
		// the immutable session anchor even when this individual call uses `cwd` or starts with `cd`.
		// Keep these values host-owned: tool-supplied env cannot replace them.
		let env = requestedEnv;
		let trustedSessionRoot = containmentRoot;
		let trustedOperatorHome = os.homedir();
		if (fence !== undefined) {
			const [canonicalSessionRoot, canonicalOperatorHome] = await Promise.all([
				canonicalizeSandboxContextPath(containmentRoot),
				canonicalizeSandboxContextPath(trustedOperatorHome),
			]);
			trustedSessionRoot = canonicalSessionRoot;
			trustedOperatorHome = canonicalOperatorHome;
			env = {
				...requestedEnv,
				[SANDBOX_SESSION_ROOT_ENV]: trustedSessionRoot,
				[SANDBOX_OPERATOR_HOME_ENV]: trustedOperatorHome,
			};
		}

		const localOptions = {
			getArtifactsDir: this.session.getArtifactsDir,
			getSessionId: this.session.getSessionId,
		};
		const internalUrlOptions: InternalUrlExpansionOptions = {
			skills: this.session.skills ?? [],
			internalRouter: this.session.internalRouter,
			localOptions,
			// Refuse a URL resolving outside the session's boundary rather than handing bash a path the
			// session's own `read` tool would deny (#2468). The roots below are the session's own, which
			// the boundary denies wholesale because they sit under the sessions directory.
			readBoundary: readBoundaryFor(fence, this.session.cwd),
			sessionOwnedRoots: () => {
				const roots = [resolveLocalRoot(localOptions)];
				const artifactsDir = this.session.getArtifactsDir?.();
				if (artifactsDir) roots.push(artifactsDir);
				return roots;
			},
		};
		if (expandUrls) {
			command = await expandInternalUrls(command, { ...internalUrlOptions, ensureLocalParentDirs: true });
		}

		// `env` values are NEVER expanded. The tool description recommends `env` for multiline,
		// quote-heavy, or untrusted values, so that channel has to stay byte-exact — expanding it
		// silently rewrote data the caller had deliberately routed around the shell (#2468).

		// Resolve protocol URLs (skill://, agent://, etc.) in extracted cwd.
		if (cwd?.includes("://")) {
			cwd = await expandInternalUrls(cwd, { ...internalUrlOptions, noEscape: true });
		}

		const commandCwd = cwd ? resolveToCwd(cwd, this.session.cwd) : this.session.cwd;
		await assertUsableDirectory(commandCwd);

		// Clamp to reasonable range: 1s - 3600s (1 hour)
		const timeoutSec = clampTimeout("bash", rawTimeout);
		const timeoutMs = timeoutSec * 1000;

		// Build secret masking callback from the session obfuscator (always-on for env secrets).
		const obfuscator = this.session.obfuscator;
		_sessionObfuscator = obfuscator; // Keep module-level ref fresh for renderer
		const maskSecrets = obfuscator?.hasSecrets() ? (t: string) => obfuscator.obfuscate(t) : undefined;
		const execution: CommandExecutionContext = {
			command: maskSecrets ? maskSecrets(command) : command,
			cwd: commandCwd,
			startedAt: performance.now(),
		};
		if ((asyncRequested || yieldMs !== undefined) && sandboxCheckInvocation) {
			throw new ToolError("Sandbox check must run synchronously so its synthetic fixtures can be removed.");
		}

		if (yieldMs !== undefined) {
			const owner = this.session.getSessionId?.();
			const admittedContext = captureContextExecution(this.session.settings);
			const admittedAsk = isRemoteAsk(this.session.settings);
			const admittedFence = JSON.stringify(fence);
			if (admittedAsk) {
				const choice = await ctx?.ui?.select(
					`Approve terminal command\n${execution.command}`,
					["Allow once", "Decline"],
					{ signal },
				);
				if (choice !== "Allow once") throw new ToolError("Terminal execution declined.");
			}
			const result = await startResumableTerminal(
				this.session,
				{ command, cwd: commandCwd, timeoutMs, env, maskSecrets, fence },
				execution.command,
				yieldMs,
				() =>
					owner === this.session.getSessionId?.() &&
					this.session.settings.get("async.enabled") &&
					admittedAsk === isRemoteAsk(this.session.settings) &&
					admittedFence === JSON.stringify(this.#containmentFence()) &&
					isCurrentXcshExecution(this.session.settings, admittedContext),
				signal,
				expectedExitCodes,
			);
			const terminal = result.details;
			const finished =
				terminal.state === "running"
					? undefined
					: {
							exitCode: terminal.exitCode,
							failed:
								terminal.state !== "exited" || !isAcceptedBashExitCode(terminal.exitCode, expectedExitCodes),
						};
			return {
				...result,
				...(finished?.failed ? { isError: true } : {}),
				details: { terminal, execution: commandExecution(execution, terminal.output, finished) },
			};
		}

		if (asyncRequested) {
			if (!this.session.asyncJobManager) {
				throw new ToolError("Async job manager unavailable for this session.");
			}
			const job = this.#startManagedBashJob({
				execution,
				command,
				commandCwd,
				timeoutMs,
				timeoutSec,
				expectedExitCodes,
				headLines,
				tailLines,
				resolvedEnv: env,
				maskSecrets,
				onUpdate,
				startBackgrounded: true,
			});
			return this.#buildBackgroundStartResult(job.jobId, job.label, "", timeoutSec, execution);
		}

		if (this.#autoBackgroundEnabled && !pty && this.session.asyncJobManager && !sandboxCheckInvocation) {
			const autoBackgroundWaitMs = this.#resolveAutoBackgroundWaitMs(timeoutMs);
			const startBackgrounded = autoBackgroundWaitMs === 0;
			const job = this.#startManagedBashJob({
				execution,
				command,
				commandCwd,
				timeoutMs,
				timeoutSec,
				expectedExitCodes,
				headLines,
				tailLines,
				resolvedEnv: env,
				maskSecrets,
				onUpdate,
				startBackgrounded,
			});
			if (startBackgrounded) {
				return this.#buildBackgroundStartResult(job.jobId, job.label, "", timeoutSec, execution);
			}
			const waitResult = await this.#waitForManagedBashJob(job, autoBackgroundWaitMs, signal);
			if (waitResult.kind === "completed") {
				this.session.asyncJobManager.acknowledgeDeliveries([job.jobId]);
				return waitResult.result;
			}
			if (waitResult.kind === "failed") {
				this.session.asyncJobManager.acknowledgeDeliveries([job.jobId]);
				throw waitResult.error;
			}
			if (waitResult.kind === "aborted") {
				this.session.asyncJobManager.cancel(job.jobId, signal?.reason);
				this.session.asyncJobManager.acknowledgeDeliveries([job.jobId]);
				const output = job.getLatestText();
				throw new ToolAbortError(output || "Command aborted", {
					execution: commandExecution(execution, output, {
						exitCode: undefined,
						failed: true,
						terminationReason: commandAbortReason(signal),
					}),
				});
			}
			job.setBackgrounded(true);
			return this.#buildBackgroundStartResult(job.jobId, job.label, job.getLatestText(), timeoutSec, execution);
		}

		// Track output for streaming updates (tail only)
		const tailBuffer = new TailBuffer(DEFAULT_MAX_BYTES);

		// Allocate artifact for truncated output storage
		const { path: artifactPath, id: artifactId } = (await this.session.allocateOutputArtifact?.("bash")) ?? {};

		// Both OS backends reach the PTY child: seatbelt wraps argv on macOS, while the vendored
		// portable-pty hook applies Landlock immediately after fork on Linux. Scanner-only platforms keep
		// their existing PTY behavior; disabling interactivity there would improve containment by nothing.
		const usePty = pty && $env.PI_NO_PTY !== "1" && ctx?.hasUI === true && ctx.ui !== undefined;
		let sandboxCheckSibling: string | undefined;
		if (sandboxCheckInvocation) {
			// Landlock cannot add a newly-created child to an already-applied profile. Prepare the named
			// sibling before the child is confined so the diagnostic measures reachability, not whether a
			// nested sandbox can widen itself. The host owns both this path and its cleanup.
			sandboxCheckSibling = await fs.promises.mkdtemp(
				path.join(
					sandboxCheckSiblingRoot(trustedSessionRoot, trustedOperatorHome),
					".xcsh-sandbox-check-live-sibling-",
				),
			);
			await Bun.write(path.join(sandboxCheckSibling, "named.txt"), "sibling\n");
			const namedSiblingExpectation =
				process.platform === "darwin" && seatbeltFenceVerdict(fence, sandboxCheckSibling, "read") === "deny"
					? "denied"
					: "allowed";
			env = {
				...env,
				[SANDBOX_CHECK_NAMED_SIBLING_ENV]: sandboxCheckSibling,
				[SANDBOX_CHECK_NAMED_SIBLING_EXPECTATION_ENV]: namedSiblingExpectation,
			};
		}

		let result: BashResult | BashInteractiveResult;
		try {
			result = usePty
				? await runInteractiveBashPty(ctx.ui!, {
						command,
						cwd: commandCwd,
						timeoutMs,
						signal,
						env,
						artifactPath,
						artifactId,
						maskSecrets,
						// The same fence that decided `ptyConfinable`, so the gate and the enforcement can
						// never be looking at different answers.
						fence,
					})
				: await executeBash(command, {
						cwd: commandCwd,
						sessionKey: this.session.getSessionId?.() ?? undefined,
						timeout: timeoutMs,
						signal,
						env,
						artifactPath,
						artifactId,
						maskSecrets,
						fence,
						onChunk: chunk => {
							tailBuffer.append(chunk);
							if (onUpdate) {
								const preview = maskSecrets ? maskSecrets(tailBuffer.text()) : tailBuffer.text();
								onUpdate({
									content: [{ type: "text", text: preview }],
									details: {
										execution: commandExecution(execution, preview),
										outputDelta: maskSecrets ? maskSecrets(chunk) : chunk,
									},
								});
							}
						},
					});
		} catch (error) {
			throw this.#executionError(error, execution, tailBuffer.text(), maskSecrets);
		} finally {
			if (sandboxCheckSibling !== undefined) {
				await fs.promises.rm(sandboxCheckSibling, { recursive: true, force: true });
			}
		}
		return this.#buildCompletedResult(result, timeoutSec, execution, expectedExitCodes, headLines, tailLines, signal);
	}
}

// =============================================================================
// TUI Renderer
// =============================================================================

interface BashRenderArgs {
	command?: string;
	description?: string;
	env?: Record<string, string>;
	timeout?: number;
	cwd?: string;
	__partialJson?: string;
	[key: string]: unknown;
}

interface BashRenderContext {
	/** Raw output text */
	output?: string;
	/** Whether output came from artifact storage */
	isFullOutput?: boolean;
	/** Whether output is expanded */
	expanded?: boolean;
	/** Number of preview lines when collapsed */
	previewLines?: number;
	/** Timeout in seconds */
	timeout?: number;
}

function formatBashCommand(args: BashRenderArgs): string {
	const command = replaceTabs(args.command || "…");
	const prompt = "$";
	const cwd = getProjectDir();
	const displayWorkdir = formatToolWorkingDirectory(args.cwd, cwd);
	const renderedCommand = [formatBashEnvAssignments(getBashEnvForDisplay(args), _sessionObfuscator), command]
		.filter(Boolean)
		.join(" ");
	return displayWorkdir ? `${prompt} cd ${displayWorkdir} && ${renderedCommand}` : `${prompt} ${renderedCommand}`;
}

function getBashVerboseSetting(): boolean {
	try {
		return Settings.instance.get("bash.verbose");
	} catch {
		return false;
	}
}

export const bashToolRenderer = {
	renderCall(args: BashRenderArgs, _options: RenderResultOptions, uiTheme: Theme): Component {
		let summaryText: string | undefined;
		if (args.description) {
			summaryText = args.description;
		} else if (args.command) {
			summaryText = formatBashCommand(args).replace(/\s*\\\r?\n\s*/g, " ");
		}
		const text = renderStatusLine({ icon: "pending", title: "Bash", description: summaryText }, uiTheme);
		return new Text(text, 0, 0);
	},

	renderResult(
		result: {
			content: Array<{ type: string; text?: string }>;
			details?: BashToolDetails;
			isError?: boolean;
		},
		options: RenderResultOptions & { renderContext?: BashRenderContext },
		uiTheme: Theme,
		args?: BashRenderArgs,
	): Component {
		const help = bashHelpPresentation(result.details?.helpRoutes);
		if (help) {
			const block = new CachedOutputBlock();
			return {
				render: width =>
					block.render(
						{
							header: uiTheme.fg("toolTitle", help.title),
							sections: [{ lines: help.summary }],
							width,
						},
						uiTheme,
					),
				invalidate: () => block.invalidate(),
			};
		}
		const cmdText = args ? formatBashCommand(args) : undefined;
		const isError = result.isError === true;
		const header = renderStatusLine(
			{ title: "Bash", description: args?.description ?? args?.command?.replace(/\s*\\\r?\n\s*/g, " ") },
			uiTheme,
		);
		const details = result.details;
		const outputBlock = new CachedOutputBlock();

		return {
			render: (width: number): string[] => {
				// REACTIVE: read mutable options at render time
				const { renderContext } = options;
				const expanded = renderContext?.expanded ?? options.expanded;

				// Keep active calls compact; completed calls expose bounded result evidence.
				const verbose = getBashVerboseSetting();
				if (!verbose && !expanded && options.isPartial) {
					const outputText = renderContext?.output ?? result.content?.find(c => c.type === "text")?.text ?? "";
					const hasSixel = TERMINAL.imageProtocol === ImageProtocol.Sixel && outputText.includes("\x1bP");
					if (!isError && !details?.async && !hasSixel) {
						const summaryText = args?.description ?? args?.command?.replace(/\s*\\\r?\n\s*/g, " ");
						const lineCount = outputText.split("\n").filter(line => line.trim().length > 0).length;
						return [
							truncateToWidth(
								renderStatusLine(
									{
										title: "Bash",
										description: summaryText,
										meta: lineCount > 0 ? [`${lineCount} lines`] : undefined,
									},
									uiTheme,
								),
								width,
							),
						];
					}
				}

				const previewLines = renderContext?.previewLines ?? BASH_DEFAULT_PREVIEW_LINES;

				// Get output from context (preferred) or fall back to result content
				const output = renderContext?.output ?? result.content?.find(c => c.type === "text")?.text ?? "";
				const displayOutput = output.trimEnd();
				const showingFullOutput = expanded && renderContext?.isFullOutput === true;

				const rawOutputLines = displayOutput.split("\n");
				const sixelLineMask =
					TERMINAL.imageProtocol === ImageProtocol.Sixel ? getImageLineMask(rawOutputLines) : undefined;
				const hasSixelOutput = sixelLineMask?.some(Boolean) ?? false;

				// Build truncation warning
				const timeoutSeconds = details?.timeoutSeconds ?? renderContext?.timeout;
				const timeoutLine =
					typeof timeoutSeconds === "number"
						? uiTheme.fg(
								"dim",
								`${uiTheme.format.bracketLeft}Timeout: ${timeoutSeconds}s${uiTheme.format.bracketRight}`,
							)
						: undefined;
				let warningLine: string | undefined;
				if (details?.meta?.truncation && !showingFullOutput) {
					warningLine = formatStyledTruncationWarning(details.meta, uiTheme) ?? undefined;
				}

				const outputLines: string[] = [];
				const hasOutput = displayOutput.trim().length > 0;
				if (hasOutput) {
					if (hasSixelOutput) {
						outputLines.push(
							...rawOutputLines.map((line, index) =>
								sixelLineMask?.[index] ? line : uiTheme.fg("toolOutput", replaceTabs(line)),
							),
						);
					} else if (expanded) {
						outputLines.push(...rawOutputLines.map(line => uiTheme.fg("toolOutput", replaceTabs(line))));
					} else {
						const styledOutput = rawOutputLines
							.map(line => uiTheme.fg("toolOutput", replaceTabs(line)))
							.join("\n");
						const textContent = styledOutput;
						const result = truncateToVisualLines(
							textContent,
							previewLines,
							Math.max(1, width - 3),
							0,
							options.isPartial ? "tail" : "head",
						);
						if (result.skippedCount > 0) {
							outputLines.push(
								uiTheme.fg(
									"dim",
									`… (${result.skippedCount} ${options.isPartial ? "earlier" : "more"} lines; ctrl+o to expand)`,
								),
							);
						}
						outputLines.push(...result.visualLines);
					}
				}
				if (!hasOutput && !options.isPartial) outputLines.push(uiTheme.fg("dim", "No output"));
				if (timeoutLine) outputLines.push(timeoutLine);
				if (warningLine) outputLines.push(warningLine);

				return outputBlock.render(
					{
						header,
						state: options.isPartial ? "pending" : isError ? "error" : "success",
						sections: [
							{
								lines:
									cmdText && (expanded || verbose || isError || details?.async || hasSixelOutput)
										? [uiTheme.fg("dim", cmdText)]
										: [],
							},
							{ label: uiTheme.fg("toolTitle", "Output"), lines: outputLines },
						],
						width,
					},
					uiTheme,
				);
			},
			invalidate: () => {
				outputBlock.invalidate();
			},
		};
	},
	mergeCallAndResult: true,
	inline: true,
};
