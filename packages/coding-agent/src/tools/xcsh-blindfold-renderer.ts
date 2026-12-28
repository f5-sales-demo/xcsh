import { asRecord } from "@f5-sales-demo/pi-utils";
import type { RenderResultOptions } from "../extensibility/custom-tools/types";
import type { Theme } from "../modes/theme/theme";
import { BLINDFOLD_OPERATIONS, type BlindfoldOperation } from "../services/blindfold-operations";
import { CachedOutputBlock, type OutputBlockSection } from "../tui";
import { displayApiText, parseApiJson } from "./xcsh-api-presentation";

const PROGRESS: Record<BlindfoldOperation, string> = {
	"public-key": "Retrieving public key",
	policy: "Retrieving policy",
	encrypt: "Encrypting secret",
	certificate: "Preparing certificate manifest",
	create: "Creating certificate",
	replace: "Rotating certificate",
	ensure: "Reconciling resource",
	inspect: "Inspecting certificate",
	delete: "Deleting certificate",
};

function statusTitle(status: unknown, operation: unknown): string | undefined {
	switch (status) {
		case "error":
			return "Blindfold operation stopped";
		case "material-retrieved":
			return operation === "policy" ? "Policy retrieved" : "Public key retrieved";
		case "prepared":
			return operation === "encrypt" ? "Secret encrypted" : "Certificate manifest prepared";
		case "dry-run":
			return "Client dry run complete";
		case "accepted":
			if (operation === "replace") return "Certificate rotation accepted";
			return operation === "create" ? "Certificate accepted" : "Resource accepted";
		case "unchanged":
			return "Resource unchanged";
		case "present":
			return "Certificate present";
		case "absent":
			return "Certificate absent";
		case "deleted":
			return "Certificate deleted";
	}
}

function resultRecord(value: unknown) {
	const record = asRecord(value);
	if (
		record &&
		BLINDFOLD_OPERATIONS.some(operation => operation === record.operation) &&
		statusTitle(record.status, record.operation)
	)
		return record;
}

function publicText(value: unknown): string | undefined {
	if (typeof value !== "string" || value.includes("string:///") || /-----BEGIN \w/.test(value)) return;
	return displayApiText(value, Infinity) || undefined;
}

const PUBLIC_FAILURES = new Set([
	"Plan mode: Blindfold deployments and artifact writes are blocked",
	"Blindfold namespace mismatch",
	"Blindfold context mismatch",
	"Blindfold requires tenant API credentials",
	"Blindfold operation cancelled",
	"Public key and policy document paths must be supplied together",
	"Public key and policy document files must be supplied together",
	"Cannot verify the identity of the named certificate",
	"Passphrase environment variable is unavailable",
	"Invalid PEM private key or passphrase",
	"Invalid PKCS#12 bundle or passphrase",
]);

function failureText(text: string): string {
	const message = text.replace(/^(?:Error|ToolError):\s*/, "").trim();
	if (PUBLIC_FAILURES.has(message)) return message;
	switch (message) {
		case "Certificate must match exactly one leaf":
			return "Supply a private key that matches exactly one leaf certificate.";
		case "Blindfold context changed; retry against the selected context":
			return "The selected context changed. Verify the active context before retrying.";
		case "Certificate already exists; use explicit replace to rotate":
			return "The certificate already exists. Use replace to rotate it.";
		case "Certificate does not exist; use create":
			return "The certificate is absent. Use create to deploy it.";
		default:
			return "Review the Blindfold inputs and selected context before retrying.";
	}
}

type Result = { content: Array<{ type: string; text?: string }>; details?: unknown; isError?: boolean };

export function blindfoldPresentation(result: Result, pending: boolean, theme: Theme, args?: unknown) {
	const operation = asRecord(args)?.operation as BlindfoldOperation | undefined;
	const raw = result.content.find(part => part.type === "text")?.text ?? "";
	const report = resultRecord(result.details) ?? resultRecord(parseApiJson(raw));
	const target = asRecord(report?.target);
	const summary: string[] = [];
	const evidence: string[] = [];
	const add = (lines: string[], label: string, value: unknown) => {
		const text = publicText(value);
		if (text) lines.push(`${theme.fg("dim", label)} ${theme.fg("toolOutput", text)}`);
	};
	const create = asRecord(report?.createOutcome);
	if (report) {
		add(summary, report.operation === "ensure" ? "Resource" : "Certificate", target?.name);
		add(summary, "Tenant", target?.tenant);
		add(summary, "Namespace", target?.namespace);
		if (
			report.readiness === "unverified" ||
			(report.status === "accepted" && (report.operation === "create" || report.operation === "replace"))
		) {
			summary.push(theme.fg("warning", "TLS readiness unverified"));
		}
		if (Array.isArray(create?.warnings)) {
			for (const warning of create.warnings) {
				const message = publicText(warning);
				if (message) summary.push(theme.fg("warning", message));
			}
		}
		if (Array.isArray(report.artifacts)) {
			for (const artifact of report.artifacts) add(summary, "Artifact", artifact);
		}
		if (typeof report.fingerprint === "string" && /^[0-9a-f]{64}$/i.test(report.fingerprint)) {
			add(evidence, "SHA-256 fingerprint", report.fingerprint);
		}
		add(evidence, "Expires", report.expiresAt);
		add(evidence, "Algorithm", report.algorithm);
		if (report.materialSource === "supplied") evidence.push("Used supplied public material");
		if (report.materialSource === "retrieved") evidence.push("Retrieved public material from the tenant");
	}
	const failed = !pending && (result.isError === true || report?.status === "error");
	const title = pending
		? operation && Object.hasOwn(PROGRESS, operation)
			? PROGRESS[operation]
			: "Running Blindfold"
		: failed
			? "Blindfold operation stopped"
			: ((report && statusTitle(report.status, report.operation)) ?? "Blindfold result unavailable");
	return {
		title,
		failed,
		summary: pending ? [] : failed ? [(create && publicText(create.message)) || failureText(raw)] : summary,
		evidence: pending || failed ? [] : evidence,
	};
}

export const xcshBlindfoldRenderer = {
	inline: true,
	mergeCallAndResult: true,

	renderCall(args: unknown, options: RenderResultOptions, theme: Theme) {
		return this.renderResult({ content: [] }, { ...options, isPartial: true }, theme, args);
	},

	renderResult(result: Result, options: RenderResultOptions, theme: Theme, args?: unknown) {
		const block = new CachedOutputBlock();
		return {
			render(width: number): string[] {
				const view = blindfoldPresentation(result, options.isPartial, theme, args);
				const sections: OutputBlockSection[] = [];
				if (view.summary.length) sections.push({ lines: view.summary });
				if (options.expanded && view.evidence.length) sections.push({ label: "Details", lines: view.evidence });
				return block.render(
					{
						header: theme.fg("toolTitle", view.title),
						state: options.isPartial ? "pending" : view.failed ? "error" : undefined,
						width,
						sections,
					},
					theme,
				);
			},
			invalidate() {
				block.invalidate();
			},
		};
	},
};
