import type { AgentTool, AgentToolResult } from "@f5-sales-demo/pi-agent-core";
import { prompt } from "@f5-sales-demo/pi-utils";
import { type Static, Type } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";
import template from "../prompts/tools/xcsh-blindfold.md" with { type: "text" };
import { BlindfoldService } from "../services/blindfold";
import {
	BLINDFOLD_OPERATIONS,
	blindfoldOperation,
	validateBlindfoldToolArguments,
} from "../services/blindfold-operations";
import { captureNextContextExecution, captureXcshToolExecution } from "../services/context-execution";
import type { ToolSession } from "./index";

export const blindfoldSchema = Type.Object(
	{
		operation: Type.Union(BLINDFOLD_OPERATIONS.map(v => Type.Literal(v))),
		file: Type.Optional(Type.String()),
		input: Type.Optional(Type.String()),
		publicKey: Type.Optional(Type.String()),
		policyDocument: Type.Optional(Type.String()),
		cert: Type.Optional(Type.String()),
		key: Type.Optional(Type.String()),
		bundle: Type.Optional(Type.String()),
		name: Type.Optional(Type.String()),
		namespace: Type.Optional(Type.String()),
		policy: Type.Optional(Type.String()),
		passphraseEnv: Type.Optional(Type.String({ pattern: "^[A-Za-z_][A-Za-z0-9_]*$" })),
		expectLoginProfile: Type.Optional(Type.String()),
		outputFile: Type.Optional(Type.String()),
		resultFile: Type.Optional(Type.String()),
		dryRun: Type.Optional(Type.Literal("client")),
	},
	{ additionalProperties: false },
);
/** File paths only: private inputs and encrypted results never become model content. */
export class XcshBlindfoldTool implements AgentTool<typeof blindfoldSchema> {
	readonly name = "xcsh_blindfold";
	readonly label = "Blindfold";
	readonly strict = false;
	readonly concurrency = "exclusive";
	readonly description = prompt.render(template);
	readonly parameters = blindfoldSchema;
	constructor(private readonly session: ToolSession) {}
	async execute(
		_id: string,
		args: Static<typeof blindfoldSchema>,
		signal?: AbortSignal,
	): Promise<AgentToolResult<unknown> & { isError?: boolean }> {
		if (!Value.Check(blindfoldSchema, args))
			throw new Error("Invalid Blindfold arguments; supply file paths and a passphrase environment name only");
		const offline = validateBlindfoldToolArguments(args);
		const definition = blindfoldOperation(args.operation);
		const checkPlan = () => {
			if (this.session.getPlanModeState?.()?.enabled && (definition.mutates || args.outputFile || args.resultFile))
				throw new Error("Plan mode: Blindfold deployments and artifact writes are blocked");
		};
		checkPlan();
		const admitted = offline ? undefined : captureXcshToolExecution(this.session.settings);
		if (admitted?.delegatedTenant) throw new Error("Blindfold is unavailable in managed tenant contexts.");
		const env = admitted?.environment ?? {};
		const keys = ["XCSH_API_URL", "XCSH_LOGIN_PROFILE", "XCSH_API_TOKEN", "XCSH_NAMESPACE"] as const;
		const checkNamespace = (namespace: string) => {
			if (!offline && namespace !== env.XCSH_NAMESPACE) throw new Error("Blindfold namespace mismatch");
		};
		if (definition.resource && args.namespace !== undefined) checkNamespace(args.namespace);
		if (args.expectLoginProfile && args.expectLoginProfile !== env.XCSH_LOGIN_PROFILE)
			throw new Error("Blindfold context mismatch");
		const context = admitted?.authority === "context" ? await this.session.getContextService?.() : undefined;
		const snapshot = context?.getStatus();
		const guard = () => {
			checkPlan();
			if (!admitted) return;
			const current = captureNextContextExecution(this.session.settings);
			const status = context?.getStatus();
			if (
				current.authority !== admitted.authority ||
				current.delegatedTenant?.tenantId !== admitted.delegatedTenant?.tenantId ||
				keys.some(key => current.environment[key] !== env[key]) ||
				status?.activationGeneration !== snapshot?.activationGeneration ||
				status?.contextRevision !== snapshot?.contextRevision
			)
				throw new Error("Blindfold context changed; retry against the selected context");
		};
		guard();
		const report = await new BlindfoldService({ env, cwd: this.session.cwd }).run(args, {
			signal,
			guard,
			checkNamespace,
			planMode: this.session.getPlanModeState?.()?.enabled,
		});
		return {
			content: [{ type: "text", text: JSON.stringify(report) }],
			details: report,
			isError: report.status === "error" || undefined,
		};
	}
}
