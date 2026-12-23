import type { AgentTool, AgentToolResult } from "@f5-sales-demo/pi-agent-core";
import { Text } from "@f5-sales-demo/pi-tui";
import { type Static, Type } from "@sinclair/typebox";
import type { RenderResultOptions } from "../extensibility/custom-tools/types";
import { captureXcshToolExecution } from "../services/context-execution";
import type { ToolSession } from ".";
import {
	type CertificateResult,
	certificateReport,
	certificateSummary,
	certificateWorkflow,
} from "./certificate-workflow";
import { namedHttpLoadBalancer } from "./xcsh-api-certificate";
import { displayApiText } from "./xcsh-api-presentation";

const repairSchema = Type.Union([
	Type.Object({ kind: Type.Union([Type.Literal("resume"), Type.Literal("restore")]), replacementId: Type.String() }),
	Type.Object({
		kind: Type.Literal("static_response"),
		path: Type.String(),
		statusCode: Type.Integer(),
		body: Type.String(),
	}),
	Type.Object({ kind: Type.Literal("public_port"), port: Type.Integer() }),
	Type.Object({ kind: Type.Literal("publish") }),
	Type.Object({
		kind: Type.Literal("automatic_https"),
		port: Type.Integer(),
		recreate: Type.Optional(Type.Boolean()),
	}),
]);

const schema = Type.Object({
	action: Type.Union([
		Type.Literal("start"),
		Type.Literal("check"),
		Type.Literal("status"),
		Type.Literal("cancel"),
		Type.Literal("propose_repair"),
		Type.Literal("repair_status"),
	]),
	repair: Type.Optional(repairSchema),
	proposalId: Type.Optional(Type.String()),
	replacementId: Type.Optional(Type.String()),
	handoffId: Type.Optional(
		Type.String({ description: "Trusted certificate handoff from a verified xcsh_api create." }),
	),
	namespace: Type.Optional(
		Type.String({ description: "Exact HTTP load balancer namespace when no handoff is available." }),
	),
	name: Type.Optional(Type.String({ description: "Exact HTTP load balancer name when no handoff is available." })),
	jobId: Type.Optional(Type.String({ description: "Certificate job ID for status or cancel." })),
	maxMinutes: Type.Optional(
		Type.Integer({
			minimum: 1,
			maximum: 30,
			description: "Start budget, defaults to 10 minutes. Other actions use the current observation.",
		}),
	),
});

type Params = Static<typeof schema>;
type Repairs = ReturnType<ReturnType<typeof certificateWorkflow>["repairs"]>;
type Details = {
	summary: string;
	jobId?: string;
	certificate?: CertificateResult;
	repair?:
		| Awaited<ReturnType<Repairs["propose"]>>
		| ReturnType<Repairs["status"]>
		| Awaited<ReturnType<Repairs["replacementStatus"]>>;
};
type Result = AgentToolResult<Details> & { isError?: boolean };
export const DOMAIN_CHALLENGE_TOOL = "domain_challenge_pending";

export class DomainChallengePendingTool implements AgentTool<typeof schema, Details> {
	readonly name = DOMAIN_CHALLENGE_TOOL;
	readonly label = "XC certificate verification";
	readonly parameters = schema;
	readonly description =
		"Verify an XC HTTPS automatic certificate. After verified xcsh_api create returns a certificate handoff, call start once unless explicitly asked for create-only. Tell the user when load balancer configuration is saved. Existing valid or duplicate creates end with their CRUD result. For later readiness questions use status for a running job or check once by handoff or exact namespace and name. Results separate XC issuance from public TLS. Propose DNS changes from this tool and use xcsh_api certificateDnsProposalId only after exact human approval. Use propose_repair for an explicit listener or static response change, then show its exact preview and wait for the human to enter the approval text. Apply through xcsh_api with certificateRepairProposalId and method PUT. Use repair_status to read the recorded result.";

	constructor(private readonly session: ToolSession) {}

	async execute(_callId: string, params: Params, signal?: AbortSignal): Promise<Result> {
		const workflow = certificateWorkflow(this.session);
		const snapshot = captureXcshToolExecution(this.session.settings);
		const { action, handoffId, namespace, name, jobId } = params;
		const maxMinutes = params.maxMinutes ?? undefined;
		const result = (summary: string, text = summary, details?: Omit<Details, "summary">): Result => ({
			content: [{ type: "text", text }],
			details: { summary, ...details },
		});
		const describeJob = (job: NonNullable<ReturnType<typeof workflow.job>>, reused = false) => {
			const certificate = job.resultDetails?.certificate as CertificateResult | undefined;
			const summary = `Certificate job ${job.id} ${reused ? "already " : ""}${job.status}`;
			return result(
				summary,
				[
					summary,
					job.resultText ?? job.errorText ?? (certificate && certificateReport(certificate)),
					job.status === "running" &&
						"Report this observation now. The job will deliver its completion separately.",
				]
					.filter(Boolean)
					.join("\n"),
				{ jobId: job.id, certificate },
			);
		};
		try {
			signal?.throwIfAborted();
			const target =
				namespace && name
					? namedHttpLoadBalancer(
							`/api/config/namespaces/${encodeURIComponent(namespace)}/http_loadbalancers/${encodeURIComponent(name)}`,
						)
					: undefined;
			if (action === "repair_status") {
				if (params.repair || handoffId || jobId || maxMinutes !== undefined)
					throw new Error("Use repair status with a proposal or replacement ID.");
				const repairs = workflow.repairs(snapshot);
				if (params.replacementId && target && !params.proposalId) {
					const repair = await repairs.replacementStatus(target, params.replacementId);
					return result(`Certificate replacement ${repair.stage}`, JSON.stringify(repair, null, 2), { repair });
				}
				if (!params.proposalId || params.replacementId || namespace || name) {
					throw new Error("Provide a proposal ID, or a replacement ID with its exact namespace and name.");
				}
				const repair = repairs.status(params.proposalId);
				if (!repair) throw new Error("Certificate repair proposal unavailable in the active session and XC scope.");
				return result(
					`Certificate repair ${repair.outcome?.configuration ?? repair.state}`,
					JSON.stringify(repair, null, 2),
					{ repair },
				);
			}
			if (action === "propose_repair") {
				if (
					!params.repair ||
					params.proposalId ||
					params.replacementId ||
					handoffId ||
					!target ||
					jobId ||
					maxMinutes !== undefined
				) {
					throw new Error("Provide the exact namespace, name and intended repair.");
				}
				const repair = await workflow.repairs(snapshot).propose(target, params.repair, signal);
				return result(`Certificate repair proposed · ${namespace}/${name}`, JSON.stringify(repair, null, 2), {
					repair,
				});
			}
			if (params.repair || params.proposalId || params.replacementId)
				throw new Error("Repair parameters require a repair action.");
			if (action === "status" || action === "cancel") {
				if (!jobId) throw new Error("Provide the certificate job ID with status or cancel.");
				const job = workflow.job(snapshot, jobId, { namespace, name, handoffId });
				if (!job) throw new Error("Certificate job unavailable in the active session and XC scope.");
				if (action === "cancel") this.session.certificateJobManager?.cancel(jobId);
				return describeJob(job);
			}
			if (
				jobId ||
				(action === "start" &&
					maxMinutes !== undefined &&
					(!Number.isInteger(maxMinutes) || maxMinutes < 1 || maxMinutes > 30))
			)
				throw new Error(
					"Provide a handoff ID or namespace and name. Only start accepts a budget of 1 to 30 minutes.",
				);
			const reference = workflow.resolve(snapshot, target || undefined, handoffId || undefined);
			if ((namespace && namespace !== reference.target.namespace) || (name && name !== reference.target.name))
				throw new Error("The load balancer name or namespace does not match the certificate handoff.");
			const existing = workflow.activeJob(reference);
			if (existing) return describeJob(existing, true);
			if (action === "start") {
				const job = workflow.start(snapshot, reference, maxMinutes ?? 10);
				if (job)
					return result(
						`Certificate verification ${job.existing ? "already running" : "started"} · ${reference.target.namespace}/${reference.target.name}`,
						`Certificate job ${job.id} ${job.existing ? "already running" : "started"}. The session will report the result separately.`,
						{ jobId: job.id },
					);
			}
			const certificate = await workflow.check(snapshot, reference, signal);
			const continuation =
				action === "start"
					? "\nThis one-shot session can make one check. Use a persistent session to follow issuance in the background."
					: "";
			return result(certificateSummary(certificate), certificateReport(certificate) + continuation, { certificate });
		} catch (error) {
			const message = error instanceof Error ? error.message : "Certificate verification failed.";
			return { ...result(message), isError: true };
		}
	}
}

type Renderable = { content: Array<{ type: string; text?: string }>; details?: Details };

export const domainChallengeRenderer = {
	renderCall: () => new Text("XC certificate verification", 0, 0),
	renderResult: (result: Renderable, options: RenderResultOptions) =>
		new Text(
			displayApiText(
				options.expanded
					? result.content
							.map(block => block.text)
							.filter(Boolean)
							.join("\n")
					: (result.details?.summary ?? "Checking XC certificate…"),
				Infinity,
			),
			0,
			0,
		),
	mergeCallAndResult: true,
};
