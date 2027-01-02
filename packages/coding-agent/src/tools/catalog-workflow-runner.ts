import * as fs from "node:fs";
import * as path from "node:path";
import type { AgentTool, AgentToolResult } from "@f5-sales-demo/pi-agent-core";
import { ResourceClient, validMutationSegment } from "@f5-sales-demo/pi-resource-management";
import { logger, prompt, untilAborted } from "@f5-sales-demo/pi-utils";
import { kindResolver, SingleAttemptTransport } from "@f5-sales-demo/xcsh-f5-core";
import { type Static, Type } from "@sinclair/typebox";
import { parse as parseYaml } from "yaml";
import { selectProvider } from "../browser";
import type { PageActions } from "../browser/page-actions";
import { buildNarration, resolveProfile } from "../browser/presentation-profile";
import type { BrowserProvider } from "../browser/provider";
import { CONSOLE_CATALOG_DATA } from "../internal-urls/console-catalog.generated";
import catalogWorkflowRunnerDescription from "../prompts/tools/catalog-workflow-runner.md" with { type: "text" };
import {
	assertCurrentConversationContext,
	type ContextExecutionSnapshot,
	captureXcshToolExecution,
	consoleContextChangeSignal,
	currentContextExecution,
	executionEnvironmentValue,
	isUnchangedConsoleExecution,
} from "../services/context-execution";
import { ContextService } from "../services/xcsh-context";
import { apiItemPath, apiKindFor } from "../sweep/sweep-scoring";
import type { ToolSession } from ".";
import { isTrustedApiUrl } from "./idempotency";
import type { OutputMeta } from "./output-meta";
import { ToolError, throwIfAborted } from "./tool-errors";
import { toolResult } from "./tool-result";

// =============================================================================
// Schema
// =============================================================================

const catalogWorkflowRunnerSchema = Type.Object({
	catalog_path: Type.Optional(
		Type.String({ description: "Path to a console catalog root. Omit to use the catalogue embedded in xcsh." }),
	),
	resource: Type.String({ description: 'Resource identifier, e.g. "http-load-balancer"' }),
	operation: Type.String({ description: 'Workflow operation, e.g. "create", "delete", "view"' }),
	params: Type.Optional(
		Type.Record(Type.String(), Type.Unknown(), {
			description: "Workflow parameters (name, namespace, etc.) for {placeholder} resolution",
		}),
	),
	presentation: Type.Optional(
		Type.Union(
			["fast", "guided", "instructor", "capture"].map(p => Type.Literal(p)),
			{
				description: "Presentation profile for this run; overrides the session default (browser.presentation).",
			},
		),
	),
	pace_ms: Type.Optional(Type.Number({ description: "Override the profile's inter-step delay (ms)." })),
	screenshot_dir: Type.Optional(Type.String({ description: "Directory to save screenshots" })),
	base_url: Type.Optional(Type.String({ description: "xcsh console base URL; falls back to XCSH_API_URL env var" })),
	idempotency: Type.Optional(
		Type.Union(
			["skip", "recreate", "error"].map(m => Type.Literal(m)),
			{
				description:
					"Create idempotency: 'skip' (default — no-op if the object already exists), 'recreate' (requires verified absence after any separately reviewed removal), or 'error' (run anyway and surface the console error).",
			},
		),
	),
});

type CatalogWorkflowRunnerParams = Static<typeof catalogWorkflowRunnerSchema>;

// =============================================================================
// Workflow YAML Types
// =============================================================================

interface WorkflowDefinition {
	schema: string;
	id: string;
	name: string;
	description?: string;
	resource: string;
	operation: string;
	// Catalogue `params` is a map keyed by the parameter name (see
	// urn:xcsh:console:workflow:v1), not a list.
	params?: Record<string, WorkflowParamDef>;
	steps: WorkflowStep[];
}

interface WorkflowParamDef {
	required?: boolean;
	default?: unknown;
	description?: string;
	type?: string;
	example?: unknown;
}

interface WorkflowStep {
	id: string;
	action: string;
	description?: string;
	url?: string;
	selector?: string;
	value?: string;
	values?: string[];
	key?: string;
	expected_text?: string;
	wait_for?: string;
	condition?: string;
	context?: string;
	then?: WorkflowStep[];
	timeout?: number;
	workflow?: string;
	with?: Record<string, string>;
}

// =============================================================================
// Details Types
// =============================================================================

export interface StepResult {
	stepId: string;
	action: string;
	description?: string;
	/** Instructor narration: a human-readable explanation of what this step does
	 * and why, emitted when the narration axis is "minimal" or "full". */
	narration?: string;
	status: "pass" | "fail" | "skipped";
	durationMs: number;
	error?: string;
	screenshotPath?: string;
}

export interface CatalogWorkflowRunnerDetails {
	workflowId: string;
	resource: string;
	operation: string;
	status: "pass" | "fail";
	totalDurationMs: number;
	steps: StepResult[];
	failedAtStep?: string;
	meta?: OutputMeta;
}

// =============================================================================
// Constants
// =============================================================================

const EXPECTED_SCHEMA = "urn:xcsh:console:workflow:v1";
const MAX_WORKFLOW_DEPTH = 10;

// =============================================================================
// Helpers
// =============================================================================

/**
 * Load the raw YAML text for a workflow. When `catalog_path` is provided the
 * file is read from disk; otherwise the embedded catalogue is used.
 */
export function loadWorkflowYaml(params: { catalog_path?: string; resource: string; operation: string }): string {
	const SAFE = /^[a-z0-9][a-z0-9-]*$/;
	if (!SAFE.test(params.resource) || !SAFE.test(params.operation)) {
		throw new ToolError(
			`Invalid resource or operation name: must be lowercase alphanumeric/hyphen only (got resource="${params.resource}", operation="${params.operation}")`,
		);
	}

	if (params.catalog_path) {
		let base: string;
		try {
			base = fs.realpathSync(path.resolve(params.catalog_path, "catalog/workflows"));
		} catch {
			throw new ToolError(`Catalog workflows directory not found under: ${params.catalog_path}`);
		}
		const candidate = path.resolve(base, params.resource, `${params.operation}.yaml`);
		if (!fs.existsSync(candidate)) {
			throw new ToolError(`Workflow not found: ${params.resource}/${params.operation}`);
		}
		const file = fs.realpathSync(candidate); // resolves symlinks before containment check
		if (file !== base && !file.startsWith(base + path.sep)) {
			throw new ToolError(`Path traversal detected in catalog_path`);
		}
		try {
			return fs.readFileSync(file, "utf-8");
		} catch (error) {
			const detail = error instanceof Error ? error.message : String(error);
			throw new ToolError(`Unable to read workflow ${params.resource}/${params.operation}: ${detail}`);
		}
	}
	const key = `${params.resource}/${params.operation}`;
	const text = CONSOLE_CATALOG_DATA.workflows[key];
	if (!text) {
		const available = Object.keys(CONSOLE_CATALOG_DATA.workflows).slice(0, 20).join(", ");
		throw new Error(
			`No embedded console workflow for "${key}". Available: ${available || "(none — catalogue not embedded)"}`,
		);
	}
	return text;
}

/**
 * Resolve `{placeholder}` references in a string using the provided params map.
 * Supports dotted paths: `{params.name}` resolves to the `name` key in params.
 */
function resolvePlaceholders(template: string, params: Record<string, unknown>): string {
	return template.replace(/\{([^}]+)\}/g, (_match, key: string) => {
		// Support "params.X" → look up X in params
		const resolved = key.startsWith("params.") ? params[key.slice("params.".length)] : params[key];
		return resolved !== undefined ? String(resolved) : `{${key}}`;
	});
}

/**
 * Evaluate a simple condition string.
 * Supports patterns:
 * - "params.X is set"       → truthy check
 * - "params.X is not set"   → falsy check
 * - "params.X == value"     → equality check
 */
function evaluateCondition(condition: string, params: Record<string, unknown>): boolean {
	const isSetMatch = condition.match(/^params\.(\w+)\s+is\s+set$/);
	if (isSetMatch) {
		const key = isSetMatch[1]!;
		return params[key] !== undefined && params[key] !== null && params[key] !== "";
	}

	const isNotSetMatch = condition.match(/^params\.(\w+)\s+is\s+not\s+set$/);
	if (isNotSetMatch) {
		const key = isNotSetMatch[1]!;
		return params[key] === undefined || params[key] === null || params[key] === "";
	}

	const eqMatch = condition.match(/^params\.(\w+)\s*==\s*(.+)$/);
	if (eqMatch) {
		const key = eqMatch[1]!;
		const expected = eqMatch[2]!.trim();
		return String(params[key] ?? "") === expected;
	}

	logger.warn("catalog-workflow-runner: unrecognized condition, treating as false", { condition });
	return false;
}

/**
 * Format duration in seconds with one decimal place.
 */
function formatDuration(ms: number): string {
	return `${(ms / 1000).toFixed(1)}s`;
}

/**
 * Parse a workflow reference of the form "resource/operation".
 * Both segments must be non-empty and match ^[a-z0-9][a-z0-9-]*$.
 * Throws ToolError for malformed refs.
 */
export function parseWorkflowRef(ref: string): { resource: string; operation: string } {
	const SAFE = /^[a-z0-9][a-z0-9-]*$/;
	const parts = ref.split("/");
	if (parts.length !== 2) {
		throw new ToolError(`Invalid workflow ref "${ref}": must be "resource/operation" with exactly one slash`);
	}
	const [resource, operation] = parts as [string, string];
	if (!resource || !operation) {
		throw new ToolError(`Invalid workflow ref "${ref}": both resource and operation must be non-empty`);
	}
	if (!SAFE.test(resource) || !SAFE.test(operation)) {
		throw new ToolError(
			`Invalid workflow ref "${ref}": segments must be lowercase alphanumeric/hyphen only (no uppercase, underscores, or leading hyphens)`,
		);
	}
	return { resource, operation };
}

// =============================================================================
// Tool Class
// =============================================================================

export class CatalogWorkflowRunnerTool
	implements AgentTool<typeof catalogWorkflowRunnerSchema, CatalogWorkflowRunnerDetails>
{
	readonly name = "catalog_workflow_runner";
	readonly label = "Catalog Workflow";
	readonly description: string;
	readonly parameters = catalogWorkflowRunnerSchema;
	readonly strict = true;

	readonly #toolSession: ToolSession;
	/**
	 * Optional shared browser provider. Batch callers (e.g. the CRUD sweep harness)
	 * inject ONE long-lived provider so every workflow reuses a single bridge —
	 * each `execute()` would otherwise call `selectProvider()` and try to bind the
	 * bridge port afresh, colliding with the prior call's still-open server.
	 */
	#injectedProvider: BrowserProvider | null = null;

	constructor(session: ToolSession) {
		this.#toolSession = session;
		this.description = prompt.render(catalogWorkflowRunnerDescription);
	}

	/** Inject a shared provider so repeated `execute()` calls reuse one bridge. */
	setProvider(provider: BrowserProvider): void {
		this.#injectedProvider = provider;
	}

	// -------------------------------------------------------------------------
	// YAML loading & validation
	// -------------------------------------------------------------------------

	#loadWorkflow(params: { catalog_path?: string; resource: string; operation: string }): WorkflowDefinition {
		const raw = loadWorkflowYaml(params);
		const workflow = parseYaml(raw) as WorkflowDefinition;

		if (workflow.schema !== EXPECTED_SCHEMA) {
			throw new ToolError(`Invalid workflow schema: expected "${EXPECTED_SCHEMA}", got "${workflow.schema}"`);
		}
		if (!workflow.steps || !Array.isArray(workflow.steps)) {
			throw new ToolError("Workflow has no steps array");
		}
		return workflow;
	}

	#validateParams(workflow: WorkflowDefinition, params: Record<string, unknown>): void {
		if (!workflow.params) return;
		const missing: string[] = [];
		for (const [name, paramDef] of Object.entries(workflow.params)) {
			if (paramDef.required && !(name in params)) {
				if (paramDef.default !== undefined) continue;
				missing.push(name);
			}
		}
		if (missing.length > 0) {
			throw new ToolError(`Missing required workflow params: ${missing.join(", ")}`);
		}
	}

	// -------------------------------------------------------------------------
	// Step execution
	// -------------------------------------------------------------------------

	async #executeStep(
		step: WorkflowStep,
		params: Record<string, unknown>,
		baseUrl: string,
		page: PageActions,
		options: {
			paceMs: number;
			annotations: boolean;
			narration: "none" | "minimal" | "full";
			capture: "off" | "per-step";
			screenshotDir?: string;
			stepIndex: number;
			catalogPath?: string;
			depth: number;
			/** Retry attempt (0 = first). Click steps escalate to a native DOM click
			 * on retry: some vsui controls (a role=tab "Add …" button) ignore the
			 * trusted CDP mouse dispatch and only react to a synthetic click, while
			 * others need the real events — so try real first, native on retry. */
			attempt?: number;
		},
		signal?: AbortSignal,
	): Promise<StepResult> {
		const start = performance.now();
		const result: StepResult = {
			stepId: step.id,
			action: step.action,
			description: step.description,
			status: "pass",
			durationMs: 0,
		};

		// Instructor narration: build a human-readable explanation of the step.
		result.narration = buildNarration(options.narration, step);

		// On-page callout: in instructor mode with annotations, show the narration
		// text near the step's target element before acting.
		if (result.narration && options.annotations && step.selector && page.showCallout) {
			await page.showCallout(step.selector, result.narration).catch(() => {});
		}

		try {
			throwIfAborted(signal);

			// Condition gating
			if (step.condition) {
				const conditionMet = evaluateCondition(step.condition, params);
				if (!conditionMet) {
					result.status = "skipped";
					result.durationMs = performance.now() - start;
					return result;
				}
			}

			// Resolve placeholders in relevant fields
			const resolvedUrl = step.url ? resolvePlaceholders(step.url, params) : undefined;
			const resolvedSelector = step.selector ? resolvePlaceholders(step.selector, params) : undefined;
			const resolvedValue = step.value ? resolvePlaceholders(step.value, params) : undefined;
			const resolvedValues = step.values?.map(v => resolvePlaceholders(v, params));
			const resolvedExpected = step.expected_text ? resolvePlaceholders(step.expected_text, params) : undefined;
			const resolvedWaitFor = step.wait_for ? resolvePlaceholders(step.wait_for, params) : undefined;
			const resolvedContext = step.context ? resolvePlaceholders(step.context, params) : undefined;

			switch (step.action) {
				case "navigate": {
					if (!resolvedUrl) throw new ToolError(`Step "${step.id}": navigate requires url`);
					const fullUrl = resolvedUrl.startsWith("http") ? resolvedUrl : `${baseUrl}${resolvedUrl}`;
					await page.goto(fullUrl, { waitUntil: "networkidle2" });
					// The post-navigate wait_for is a readiness gate, not the goal — the
					// navigation already completed. Treat it as best-effort: a slow or
					// absent heading must not fail the navigate step (the next step
					// resolves its own element and is itself retried). This avoids a 30s
					// wait_for timeout wedging an otherwise-successful navigation.
					if (resolvedWaitFor) {
						await page.waitFor(resolvedWaitFor, resolvedContext, 12_000).catch(() => {});
					}
					break;
				}
				case "click": {
					if (!resolvedSelector) throw new ToolError(`Step "${step.id}": click requires selector`);
					// In annotated profiles, highlight the target before clicking
					// ('look here' → pause → click).
					if (options.annotations && page.highlightElement) {
						await page.highlightElement(resolvedSelector).catch(() => {});
					}
					await page.click(resolvedSelector, resolvedContext, { native: (options.attempt ?? 0) >= 1 });
					break;
				}
				case "fill": {
					if (!resolvedSelector) throw new ToolError(`Step "${step.id}": fill requires selector`);
					if (resolvedValue === undefined) throw new ToolError(`Step "${step.id}": fill requires value`);
					await page.fill(resolvedSelector, resolvedValue, resolvedContext);
					break;
				}
				case "fill-list": {
					if (!resolvedSelector) throw new ToolError(`Step "${step.id}": fill-list requires selector`);
					if (!resolvedValues?.length) throw new ToolError(`Step "${step.id}": fill-list requires values`);
					for (const val of resolvedValues) {
						await page.fill(resolvedSelector, val, resolvedContext);
						await page.pressKey("Enter");
					}
					break;
				}
				case "select": {
					if (!resolvedSelector) throw new ToolError(`Step "${step.id}": select requires selector`);
					await page.selectOption(resolvedSelector, resolvedValue ?? "", resolvedContext);
					break;
				}
				case "selectLabel": {
					if (!resolvedSelector) throw new ToolError(`Step "${step.id}": selectLabel requires selector`);
					await (page as any).selectLabel(resolvedSelector, resolvedValue ?? "", resolvedContext);
					break;
				}
				case "assert": {
					if (!resolvedSelector) throw new ToolError(`Step "${step.id}": assert requires selector`);
					if (!resolvedExpected) throw new ToolError(`Step "${step.id}": assert requires expected_text`);
					await page.assertText(resolvedSelector, resolvedExpected, resolvedContext);
					break;
				}
				case "screenshot": {
					if (options.screenshotDir) {
						const safeId = step.id.replace(/[^a-z0-9-]/gi, "-");
						const p = path.resolve(options.screenshotDir, `${safeId}.png`);
						if (!p.startsWith(path.resolve(options.screenshotDir) + path.sep)) {
							throw new ToolError(`Screenshot path escapes screenshotDir for step "${step.id}"`);
						}
						await page.screenshot(p);
						result.screenshotPath = p;
					}
					break;
				}
				case "key-press": {
					if (!step.key) throw new ToolError(`Step "${step.id}": key-press requires key`);
					await page.pressKey(step.key);
					break;
				}
				case "wait": {
					if (!resolvedSelector) throw new ToolError(`Step "${step.id}": wait requires selector`);
					await page.waitFor(resolvedSelector, resolvedContext);
					break;
				}
				case "scroll": {
					if (!resolvedSelector) throw new ToolError(`Step "${step.id}": scroll requires selector`);
					await page.scrollIntoView(resolvedSelector, resolvedContext);
					break;
				}
				case "run-workflow": {
					if (!step.workflow) throw new ToolError(`Step "${step.id}": run-workflow requires workflow`);
					if (options.depth >= MAX_WORKFLOW_DEPTH) {
						throw new ToolError(`run-workflow nesting too deep (possible cycle) at step ${step.id}`);
					}
					const { resource, operation } = parseWorkflowRef(step.workflow);
					const childParams: Record<string, unknown> = {};
					for (const [k, v] of Object.entries(step.with ?? {})) {
						childParams[k] = resolvePlaceholders(v, params);
					}
					const childYaml = loadWorkflowYaml({
						catalog_path: options.catalogPath,
						resource,
						operation,
					});
					const childWorkflow = parseYaml(childYaml) as WorkflowDefinition;
					if (childWorkflow.schema !== EXPECTED_SCHEMA) {
						throw new ToolError(
							`Child workflow "${step.workflow}" has invalid schema: expected "${EXPECTED_SCHEMA}", got "${childWorkflow.schema}"`,
						);
					}
					if (!childWorkflow.steps || !Array.isArray(childWorkflow.steps)) {
						throw new ToolError(`Child workflow "${step.workflow}" has no steps array`);
					}
					// Apply defaults from child workflow param definitions
					if (childWorkflow.params) {
						for (const [name, paramDef] of Object.entries(childWorkflow.params)) {
							if (!(name in childParams) && paramDef.default !== undefined) {
								childParams[name] = paramDef.default;
							}
						}
					}
					this.#validateParams(childWorkflow, childParams);
					for (const childStep of childWorkflow.steps) {
						const r = await this.#executeStep(
							childStep,
							childParams,
							baseUrl,
							page,
							{ ...options, depth: options.depth + 1 },
							signal,
						);
						if (r.status === "fail") {
							throw new ToolError(
								`run-workflow "${step.workflow}" failed at child step "${childStep.id}": ${r.error}`,
							);
						}
					}
					break;
				}
				default:
					throw new ToolError(`Unknown workflow action "${step.action}" at step "${step.id}"`);
			}

			// Post-action wait_for
			if (resolvedWaitFor && step.action !== "navigate") {
				await page.waitFor(resolvedWaitFor, resolvedContext);
			}

			// Post-save self-analysis: after a save click, read the page for
			// console validation errors ("We found N error", "Field X is required",
			// "server error"). The automation must detect its own errors and report
			// them as structured failure reasons — so the workflow definition or
			// field metadata can be corrected for deterministic next iterations.
			if (step.id === "save" || (step.action === "click" && resolvedSelector?.includes("save-bt"))) {
				await new Promise(r => setTimeout(r, 1500)); // let validation errors render
				try {
					// Read ALL error text from the page (the "We found N error" banner + field-level errors)
					const errorScan = await page
						.waitFor("text('We found')", undefined, 3000)
						.then(async () => {
							// Errors detected — extract the details via javascript_tool
							try {
								const errResult: unknown = await (page as any).javascriptTool?.(
									`JSON.stringify([...document.querySelectorAll('*')].filter(e=>e.children.length===0&&/required|error|invalid/i.test(e.textContent||'')&&(e.textContent||'').length<80).map(e=>e.textContent.trim()).filter(Boolean).slice(0,5))`,
								);
								return typeof errResult === "string" ? errResult : JSON.stringify(errResult);
							} catch {
								return "console validation error (could not extract details)";
							}
						})
						.catch(() => null);

					if (errorScan) {
						result.status = "fail";
						result.error = `Console form validation failed after save: ${errorScan}. The workflow did not fill all required fields. Consult xcsh://console/<resource> for the required-field registry and update the workflow definition or contribute to api-specs-enriched.`;
						logger.warn("catalog-workflow-runner: post-save validation error detected", {
							step: step.id,
							errors: errorScan,
						});
					}
				} catch {
					// No "We found" text → no validation error → save succeeded
				}
			}

			// Execute sub-steps (then)
			if (step.then) {
				for (let i = 0; i < step.then.length; i++) {
					const subStep = step.then[i]!;
					const subResult = await this.#executeStep(subStep, params, baseUrl, page, options, signal);
					if (subResult.status === "fail") {
						result.status = "fail";
						result.error = `Sub-step "${subStep.id}" failed: ${subResult.error}`;
						break;
					}
				}
			}

			// Inter-step pacing for human-paced (annotated) runs.
			if (options.paceMs > 0 && result.status !== "fail") {
				await new Promise(resolve => setTimeout(resolve, options.paceMs));
			}

			// Per-step capture: screenshot after each successful step when the
			// capture axis is "per-step" and a screenshot directory is provided.
			if (options.capture === "per-step" && options.screenshotDir && result.status !== "fail") {
				try {
					const safeId = step.id.replace(/[^a-z0-9-]/gi, "-");
					const capturePath = path.resolve(options.screenshotDir, `step-${options.stepIndex}-${safeId}.png`);
					if (capturePath.startsWith(path.resolve(options.screenshotDir) + path.sep)) {
						await page.screenshot(capturePath);
						result.screenshotPath = capturePath;
					}
				} catch {
					// Best-effort capture; don't fail the step for a screenshot issue.
				}
			}
		} catch (e) {
			result.status = "fail";
			result.error = e instanceof Error ? e.message : String(e);

			// Capture failure screenshot
			if (options.screenshotDir) {
				try {
					const safeId = step.id.replace(/[^a-z0-9-]/gi, "-");
					const failPath = path.resolve(options.screenshotDir, `fail-${safeId}.png`);
					if (failPath.startsWith(path.resolve(options.screenshotDir) + path.sep)) {
						await page.screenshot(failPath);
						result.screenshotPath = failPath;
					}
				} catch {
					// Best-effort screenshot on failure
				}
			}
		}

		result.durationMs = performance.now() - start;
		return result;
	}

	/**
	 * Pre-flight existence check via the API (idempotency). Returns true if the
	 * named resource already exists in the target or system namespace. Best-effort:
	 * if there's no API token or the request fails, returns false (proceed with create).
	 */
	async #resourceExists(resource: string, name: string, namespace: string, baseUrl: string): Promise<boolean> {
		const token = executionEnvironmentValue("XCSH_API_TOKEN");
		// Never send the API token to an untrusted host (SSRF / credential leak).
		if (!token || !isTrustedApiUrl(baseUrl, executionEnvironmentValue("XCSH_API_URL"))) return false;
		for (const ns of [namespace, "system"]) {
			try {
				const r = await fetch(`${baseUrl.replace(/\/+$/, "")}${apiItemPath(resource, ns, name)}`, {
					headers: { Authorization: `APIToken ${token}` },
					signal: AbortSignal.timeout(8000),
				});
				if (r.ok) return true;
			} catch {
				/* try next ns */
			}
		}
		return false;
	}

	/**
	 * A recreation can only start from a verified absent target. Existing objects
	 * are handled by the resource command's independent review and readback.
	 */
	async #requireRecreationAbsence(
		resource: string,
		params: Record<string, unknown>,
		baseUrl: string,
		execution: ContextExecutionSnapshot,
		assertCurrent: () => void,
		signal?: AbortSignal,
	): Promise<void> {
		const environment = execution.environment;
		const apiUrl = environment.XCSH_API_URL;
		const apiToken = environment.XCSH_API_TOKEN;
		if (execution.authority !== "context" || !environment.XCSH_LOGIN_PROFILE || !apiUrl || !apiToken)
			throw new ToolError("Recreation needs an active direct F5 XC login profile.");
		const { name, namespace } = params;
		if (
			typeof name !== "string" ||
			typeof namespace !== "string" ||
			!validMutationSegment(name) ||
			!validMutationSegment(namespace)
		)
			throw new ToolError("Recreation needs an exact resource name and namespace.");
		if (namespace !== environment.XCSH_NAMESPACE)
			throw new ToolError("Recreation must use the selected namespace. Select the intended namespace first.");

		const origin = URL.parse(apiUrl);
		const console = URL.parse(baseUrl);
		if (
			!origin ||
			!console ||
			origin.origin !== console.origin ||
			`${origin.origin}/` !== origin.href ||
			`${console.origin}/` !== console.href ||
			!isTrustedApiUrl(baseUrl, apiUrl)
		)
			throw new ToolError("Recreation must use the active F5 XC origin.");

		const kind = kindResolver.resolveKind(apiKindFor(resource).slice(0, -1));
		if (
			!kind.paths.get.includes("{namespace}") ||
			!kind.paths.get.includes("{name}") ||
			!kind.mutationContract?.("delete").notFound
		)
			throw new ToolError("The API catalog cannot verify absence for this resource in the selected namespace.");

		const client = new ResourceClient({
			apiUrl: origin.origin,
			apiToken,
			namespace,
			transport: new SingleAttemptTransport(apiToken, signal),
			signal,
			assertCurrent,
		});
		const inspection = await client.inspectForMutation(kind, name, namespace);
		assertCurrent();
		if (inspection.status === 404) return;
		if (inspection.status === 200 && inspection.body) {
			throw new ToolError(
				`Recreation requires reviewed removal of ${kind.kind} ${JSON.stringify(name)} in namespace ${JSON.stringify(namespace)} at ${origin.origin}. Use the reviewed /delete command for this target and rerun the workflow after it verifies absence.`,
			);
		}
		throw new ToolError(
			"Could not verify resource absence in the selected namespace. Check the current state before retrying.",
		);
	}

	// -------------------------------------------------------------------------
	// Main execute
	// -------------------------------------------------------------------------

	async execute(
		_toolCallId: string,
		inputParams: CatalogWorkflowRunnerParams,
		signal?: AbortSignal,
	): Promise<AgentToolResult<CatalogWorkflowRunnerDetails>> {
		return untilAborted(signal, async () => {
			// Workflow steps can submit forms even when the operation is named "read".
			if (this.#toolSession.getPlanModeState?.()?.enabled) {
				throw new ToolError(
					"Plan mode: Console workflow execution requires approval. Read xcsh://console/ for the workflow and field contracts.",
				);
			}
			const settings = this.#toolSession.settings;
			const execution = captureXcshToolExecution(settings);
			if (execution.delegatedTenant)
				throw new ToolError(
					"Console workflows are unavailable in managed tenant contexts. Use scoped XC API operations.",
				);
			const totalStart = performance.now();
			const mode = inputParams.idempotency ?? "skip";
			const recreating = inputParams.operation === "create" && mode === "recreate";
			const contextSignal = recreating ? consoleContextChangeSignal(settings) : undefined;
			const runSignal =
				contextSignal && signal ? AbortSignal.any([signal, contextSignal]) : (contextSignal ?? signal);
			const assertRecreationCurrent = () => {
				if (!recreating) return;
				if (contextSignal?.aborted || !isUnchangedConsoleExecution(settings, execution))
					throw new ToolError("The F5 XC scope changed during the recreation preflight.");
				throwIfAborted(runSignal);
				assertCurrentConversationContext();
			};

			// Load & validate
			const workflow = this.#loadWorkflow({
				catalog_path: inputParams.catalog_path,
				resource: inputParams.resource,
				operation: inputParams.operation,
			});
			const params: Record<string, unknown> = { ...inputParams.params };

			// Apply defaults from workflow param definitions
			if (workflow.params) {
				for (const [name, paramDef] of Object.entries(workflow.params)) {
					if (!(name in params) && paramDef.default !== undefined) {
						params[name] = paramDef.default;
					}
				}
			}

			// Default the namespace param from the active context when absent.
			if (params.namespace === undefined) {
				try {
					const ns = recreating
						? execution.environment.XCSH_NAMESPACE
						: currentContextExecution()
							? executionEnvironmentValue("XCSH_NAMESPACE")
							: ContextService.instance.activeNamespace;
					if (ns) params.namespace = ns;
				} catch {
					/* no active context; validateParams will report if required */
				}
			}

			this.#validateParams(workflow, params);

			// Resolve base URL: explicit param > env > active context.
			let activeApiUrl: string | null = null;
			try {
				activeApiUrl = currentContextExecution()
					? (executionEnvironmentValue("XCSH_API_URL") ?? null)
					: ContextService.instance.activeApiUrl;
			} catch {
				activeApiUrl = null; // ContextService not initialized (e.g. unit context)
			}
			const baseUrl =
				inputParams.base_url ??
				(recreating
					? execution.environment.XCSH_API_URL
					: (executionEnvironmentValue("XCSH_API_URL") ?? activeApiUrl)) ??
				"";
			if (!baseUrl) {
				throw new ToolError(
					"No base_url provided, XCSH_API_URL is not set, and no active tenant context. Run `/login activate <name>` or pass base_url.",
				);
			}

			const stepResults: StepResult[] = [];
			if (recreating) {
				const start = performance.now();
				if (workflow.resource !== inputParams.resource || workflow.operation !== "create")
					throw new ToolError("The loaded workflow does not match the requested recreation target.");
				assertRecreationCurrent();
				await this.#requireRecreationAbsence(
					inputParams.resource,
					params,
					baseUrl,
					execution,
					assertRecreationCurrent,
					runSignal,
				);
				stepResults.push({
					stepId: "pre-create-check",
					action: "pre-create-check",
					description: "Absence verified by exact resource read",
					status: "pass",
					durationMs: performance.now() - start,
				});
			}

			// Options
			const screenshotDir = inputParams.screenshot_dir;

			// Ensure screenshot directory exists
			if (screenshotDir && !fs.existsSync(screenshotDir)) {
				fs.mkdirSync(screenshotDir, { recursive: true });
			}

			const axes = resolveProfile(
				inputParams.presentation,
				inputParams.pace_ms !== undefined ? { paceMs: inputParams.pace_ms } : undefined,
				settings.get("browser.presentation") as string | undefined,
			);

			// Reuse an injected shared provider when present, otherwise attach through the configured provider.
			const provider = this.#injectedProvider ?? (await selectProvider(settings));
			assertRecreationCurrent();
			const acquired = await provider.acquire(baseUrl);
			const page = acquired.page;
			let failedAtStep: string | undefined;

			try {
				assertRecreationCurrent();
				if (axes.annotations && page.setExplainMode) await page.setExplainMode(true).catch(() => {});
				let skipSteps = false;
				if (mode === "skip" && inputParams.operation === "create" && typeof params.name === "string") {
					skipSteps = await this.#resourceExists(
						inputParams.resource,
						params.name,
						typeof params.namespace === "string" ? params.namespace : "system",
						baseUrl,
					);
					if (skipSteps) {
						stepResults.push({
							stepId: "pre-create-check",
							action: "pre-create-check",
							description: `${inputParams.resource} "${params.name}" already exists — skipped (idempotent)`,
							status: "pass",
							durationMs: 0,
						});
					}
				}

				for (let i = 0; !skipSteps && i < workflow.steps.length; i++) {
					throwIfAborted(runSignal);
					assertRecreationCurrent();
					const step = workflow.steps[i]!;
					// Step-level retry: browser automation against a heavy SPA is
					// transiently flaky (an element mid-animation, a debugger context
					// settling, a one-off evaluate timeout). Each underlying op is
					// already time-bounded, so a transient failure surfaces as a failed
					// step within seconds — retrying it once or twice absorbs the
					// flakiness without re-running the whole workflow (or re-acquiring
					// the browser). Non-idempotent steps are safe to retry here because
					// they failed (the action did not take effect).
					const opts = {
						paceMs: axes.paceMs,
						annotations: axes.annotations,
						narration: axes.narration,
						capture: axes.capture,
						screenshotDir,
						stepIndex: i,
						catalogPath: inputParams.catalog_path,
						depth: 0,
					};
					let stepResult = await this.#executeStep(
						step,
						params,
						baseUrl,
						page,
						{ ...opts, attempt: 0 },
						runSignal,
					);
					for (let attempt = 1; attempt <= 2 && stepResult.status === "fail"; attempt++) {
						throwIfAborted(runSignal);
						logger.warn("catalog-workflow-runner: retrying failed step", {
							step: step.id,
							attempt,
							error: stepResult.error,
						});
						await new Promise(r => setTimeout(r, 1000 * attempt));
						assertRecreationCurrent();
						stepResult = await this.#executeStep(step, params, baseUrl, page, { ...opts, attempt }, runSignal);
					}
					stepResults.push(stepResult);

					if (stepResult.status === "fail") {
						failedAtStep = step.id;
						break;
					}
				}
			} finally {
				if (axes.annotations && page.setExplainMode) await page.setExplainMode(false).catch(() => {});
				await acquired.release();
			}

			const totalDurationMs = performance.now() - totalStart;
			const overallStatus = failedAtStep ? "fail" : "pass";
			const workflowId = `${inputParams.resource}-${inputParams.operation}`;

			const details: CatalogWorkflowRunnerDetails = {
				workflowId,
				resource: inputParams.resource,
				operation: inputParams.operation,
				status: overallStatus,
				totalDurationMs,
				steps: stepResults,
				failedAtStep,
			};

			// Format text report
			const statusLabel = overallStatus === "pass" ? "PASS" : "FAIL";
			const header = [
				`Workflow: ${workflow.name} (${workflowId})`,
				`Status: ${statusLabel}`,
				`Duration: ${formatDuration(totalDurationMs)}`,
				"",
				"Steps:",
			];

			const stepLines = stepResults.map(sr => {
				const tag = sr.status === "pass" ? "PASS" : sr.status === "fail" ? "FAIL" : "SKIPPED";
				const desc = sr.description ?? sr.error ?? "";
				const dur = formatDuration(sr.durationMs);
				return `   [${tag.padEnd(7)}] ${sr.stepId.padEnd(24)} ${desc.padEnd(40).slice(0, 40)} (${dur})`;
			});

			const text = [...header, ...stepLines].join("\n");

			return toolResult(details).text(text).done();
		});
	}
}
