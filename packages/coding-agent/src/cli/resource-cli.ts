import * as fs from "node:fs/promises";
import {
	formatManifestOutput,
	formatResourceOperationReport,
	ResourceClient,
	type ResourceOperation,
	type ResourceOperationReport,
	readManifestInputs,
	runResourceOperation,
} from "@f5-sales-demo/pi-resource-management";
import { getProjectDir, getXCSHConfigDir } from "@f5-sales-demo/pi-utils";
import { CreateQuotaPreflight, quotaReadSignal, SingleAttemptTransport } from "@f5-sales-demo/xcsh-f5-core";
import { kindResolver } from "../resource-management/index";
import {
	captureContextExecution,
	currentContextExecution,
	executionEnvironmentValue,
} from "../services/context-execution";
import { assertDelegatedRequest } from "../services/xcsh-delegated-access";

export interface ResourceCliArgs {
	operation: ResourceOperation;
	loginProfile?: string;
	filenames?: string[];
	kind?: string;
	name?: string;
	all?: boolean;
	namespace?: string;
	outputFormat?: "json" | "yaml" | "table" | "wide";
	recursive?: boolean;
	dryRun?: "client";
	resultFile?: string;
	outputFile?: string;
}

export interface ResourceEnvironment {
	apiUrl?: string;
	apiToken?: string;
	defaultNamespace?: string;
}

export function resolveResourceEnvironment(env?: Readonly<Record<string, string | undefined>>): ResourceEnvironment {
	return {
		apiUrl: env ? env.XCSH_API_URL : executionEnvironmentValue("XCSH_API_URL"),
		apiToken: env ? env.XCSH_API_TOKEN : executionEnvironmentValue("XCSH_API_TOKEN"),
		defaultNamespace: env ? env.XCSH_NAMESPACE : executionEnvironmentValue("XCSH_NAMESPACE"),
	};
}

export function exitCodeForResourceReport(report: ResourceOperationReport): 0 | 1 | 2 {
	if (report.success) return 0;
	const failures = report.results.filter(result => result.status === "error" || result.status === "skipped");
	return failures.length > 0 && failures.every(result => result.error?.kind === "validation") ? 2 : 1;
}

export function formatResourceCliOutput(
	report: ResourceOperationReport,
	format: "json" | "yaml" | "table" | "wide",
): string {
	if (report.operation === "export" && (format === "json" || format === "yaml")) {
		const manifests = report.results.flatMap(result => (result.manifest ? [result.manifest] : []));
		return formatManifestOutput(manifests, format);
	}
	return formatResourceOperationReport(report, format);
}

export async function runResourceCli(args: ResourceCliArgs): Promise<void> {
	let report: ResourceOperationReport;

	try {
		const requiresApi = args.operation !== "validate";
		let snapshot = currentContextExecution();
		if (requiresApi && !snapshot) {
			const { Settings } = await import("../config/settings");
			const { ContextService } = await import("../services/xcsh-context");
			const cwd = getProjectDir();
			const settings = await Settings.init({ cwd, inMemory: true });
			await ContextService.init(getXCSHConfigDir()).activateSavedSelection(cwd, args.loginProfile);
			snapshot = captureContextExecution(settings);
		}
		const env = resolveResourceEnvironment(snapshot?.environment);
		const tenant = snapshot?.delegatedTenant;
		const manifestOperation = ["apply", "create", "update", "get", "delete", "diff", "validate"].includes(
			args.operation,
		);
		let inputs =
			manifestOperation && (args.filenames?.length ?? 0) > 0
				? await readManifestInputs(args.filenames ?? [], args.recursive ?? false)
				: undefined;

		if (args.operation === "delete" && !inputs && args.kind && args.name) {
			const namespace = args.namespace ?? env.defaultNamespace;
			const rawObject = { kind: args.kind, metadata: { name: args.name, namespace }, spec: {} };
			inputs = [
				{
					index: 0,
					sourcePath: "command-line",
					manifest: {
						kind: args.kind,
						metadata: { name: args.name, namespace },
						spec: {},
						rawObject,
					},
				},
			];
		}

		let client: ResourceClient | undefined;
		if (requiresApi && env.apiUrl && env.apiToken) {
			const apiUrl = env.apiUrl;
			const assertUrl = tenant ? (url: string) => assertDelegatedRequest(apiUrl, url) : undefined;
			const transport = new SingleAttemptTransport(env.apiToken, undefined, assertUrl);
			const quotaTransport = new SingleAttemptTransport(env.apiToken, undefined, assertUrl, quotaReadSignal);
			client = new ResourceClient({
				apiUrl,
				apiToken: env.apiToken,
				tenant: tenant?.tenantId,
				namespace: env.defaultNamespace ?? "",
				transport,
				createQuota: new CreateQuotaPreflight(apiUrl, quotaTransport),
			});
		}

		report = await runResourceOperation({
			operation: args.operation,
			kindResolver,
			client,
			inputs,
			kind: args.kind,
			name: args.name,
			all: args.all,
			namespaceOverride: args.namespace,
			defaultNamespace: env.defaultNamespace,
			dryRun: args.dryRun,
		});
	} catch (error) {
		report = {
			schemaVersion: 1,
			operation: args.operation,
			success: false,
			counts: { total: 1, succeeded: 0, failed: 1, error: 1 },
			results: [
				{
					index: 0,
					status: "error",
					error: { kind: "validation", message: error instanceof Error ? error.message : String(error) },
				},
			],
		};
	}

	const json = `${JSON.stringify(report, null, 2)}\n`;
	if (args.resultFile) await fs.writeFile(args.resultFile, json, "utf8");
	const output = `${formatResourceCliOutput(report, args.outputFormat ?? "table")}\n`;
	if (args.outputFile) await fs.writeFile(args.outputFile, output, "utf8");
	else process.stdout.write(output);
	process.exitCode = exitCodeForResourceReport(report);
}
