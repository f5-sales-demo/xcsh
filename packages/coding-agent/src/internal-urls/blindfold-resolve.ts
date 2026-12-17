import { prompt } from "@f5-sales-demo/pi-utils";
import indexTemplate from "../prompts/internal-urls/blindfold-index.md" with { type: "text" };
import taskTemplate from "../prompts/internal-urls/blindfold-task.md" with { type: "text" };
import {
	BLINDFOLD_OPERATIONS,
	type BlindfoldOperation,
	describeBlindfoldOperation,
} from "../services/blindfold-operations";
import type { RuntimeBuildInfo } from "./build-info-runtime";
import { EMBEDDED_DOCS } from "./docs-index.generated";
import type { InternalResource, InternalUrl } from "./types";

const SOURCE_PATH = "docs/en/f5-distributed-cloud/blindfold-certificates.mdx";
const TASKS = {
	encrypt: {
		operations: ["public-key", "policy", "encrypt"],
		guidance:
			"Use file paths for inputs and retain encrypted results with outputFile. Offline encryption uses both publicKey and policyDocument.",
	},
	certificate: {
		operations: ["certificate", "create", "inspect", "replace", "delete", "ensure", "public-key", "policy"],
		guidance:
			"For online work, use xcsh_context list and validate with the exact saved selector and source. Confirm the admitted context with status and activate the intended context when the user requests it. Use the active context ID as contextName and use its namespace. Prepare with certificate for a local artifact, create for a new object, and replace to rotate. Inspect by name and compare the public fingerprint. Use delete only for requested teardown. For offline preparation, supply publicKey, policyDocument, and an explicit namespace.",
	},
	verify: {
		operations: ["inspect"],
		guidance:
			"Use named inspection to establish resource presence and leaf fingerprint. For an uncertain write, inspect before considering another mutation. HTTPS readiness needs its own check.",
	},
} satisfies Record<string, { operations: BlindfoldOperation[]; guidance: string }>;

/** Extract complete maintained sections, failing visibly if the guide structure drifts. */
function section(guide: string, heading: string): string {
	const marker = `## ${heading}\n`;
	const start = guide.indexOf(marker);
	if (start < 0) throw new Error(`Blindfold guide section missing: ${heading}`);
	const end = guide.indexOf("\n## ", start + marker.length);
	return guide.slice(start, end < 0 ? undefined : end).trim();
}

export function resolveBlindfold(url: InternalUrl, info: RuntimeBuildInfo): InternalResource {
	const task = (url.rawPathname ?? url.pathname).replace(/^\/+|\/+$/g, "");
	const operation = task.startsWith("operations/") ? task.slice("operations/".length) : undefined;
	if (
		new URL(url.href).search ||
		new URL(url.href).hash ||
		(task && !Object.hasOwn(TASKS, task) && !BLINDFOLD_OPERATIONS.some(value => value === operation))
	)
		throw new Error(
			"Unknown Blindfold route. Valid destinations: xcsh://blindfold/, xcsh://blindfold/encrypt, xcsh://blindfold/certificate, xcsh://blindfold/verify, xcsh://blindfold/operations/<operation>",
		);
	const sourceUrl = `https://github.com/f5-sales-demo/xcsh/blob/${info.commit}/${SOURCE_PATH}`;
	if (operation) {
		const content = describeBlindfoldOperation(operation as BlindfoldOperation);
		return {
			url: url.href,
			content,
			contentType: "text/markdown",
			size: Buffer.byteLength(content),
			sourcePath: SOURCE_PATH,
		};
	}
	const definition = TASKS[task as keyof typeof TASKS];
	const operations = definition?.operations.map(op => `- [${op}](xcsh://blindfold/operations/${op})`).join("\n");
	const guidance = definition?.guidance ?? "";
	const guide = EMBEDDED_DOCS[SOURCE_PATH.replace(/^docs\//, "")];
	const verify = task === "verify" && guide ? section(guide, "Verify HTTPS after API acceptance") : "";
	const content = prompt.render(task ? taskTemplate : indexTemplate, {
		task,
		sourceUrl,
		version: info.version,
		commit: info.shortCommit,
		sections: [guidance, operations, verify].filter(Boolean).join("\n\n"),
	});
	const size = Buffer.byteLength(content);
	if (!task && size > 2048) throw new Error("Blindfold task index exceeds 2 KiB");
	return { url: url.href, content, contentType: "text/markdown", size, sourcePath: SOURCE_PATH };
}
