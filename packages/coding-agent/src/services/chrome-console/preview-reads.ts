import type { HTTPRequest, Page } from "puppeteer-core";
import { consoleRequestForMode } from "./routes";

type Issue = number | "interrupted" | "pending";
type PreviewReads = { pending: Map<string, number>; issues: Map<string, Issue> };

function emptyReads(): PreviewReads {
	return { pending: new Map(), issues: new Map() };
}

function describeIssue(operation: string, issue: Issue): string {
	if (issue === "pending") return `${operation} was still loading.`;
	if (issue === "interrupted") return `${operation} was interrupted. Reopen the view to retry.`;
	if (issue === 401 || issue === 403) {
		return `${operation} failed (HTTP ${issue}). Check the active /context and its API token permissions.`;
	}
	if (issue === 429) return `${operation} was rate limited (HTTP 429). Wait before reopening the view.`;
	if (issue >= 500) return `${operation} failed (HTTP ${issue}). Reopen the view to retry.`;
	return `${operation} failed (HTTP ${issue}).`;
}

// Report only fixed operation names and status codes. Bind the result to the
// navigation that issued the request, even when another page is open by completion.
export function observeConsolePreviewReads(page: Page, origin: string, prefix: string) {
	let view = emptyReads();
	const started = new WeakMap<HTTPRequest, { view: PreviewReads; operation: string }>();
	page.on("request", request => {
		if (!request.url().startsWith(origin + "/")) return;
		const url = new URL(request.url());
		const admitted = consoleRequestForMode(request.method(), url.pathname + url.search, prefix, false, "preview");
		if (!admitted || admitted === "method-refused" || !admitted.previewOperation) return;
		const operation = admitted.previewOperation;
		started.set(request, { view, operation });
		view.pending.set(operation, (view.pending.get(operation) ?? 0) + 1);
	});
	const finish = (request: HTTPRequest, issue?: Issue) => {
		const reading = started.get(request);
		if (!reading) return;
		started.delete(request);
		const { operation, view } = reading;
		const pending = (view.pending.get(operation) ?? 1) - 1;
		if (pending) view.pending.set(operation, pending);
		else view.pending.delete(operation);
		if (issue !== undefined && !view.issues.has(operation)) view.issues.set(operation, issue);
	};
	page.on("requestfinished", request => {
		const status = request.response()?.status();
		finish(request, status !== undefined && status >= 400 ? status : undefined);
	});
	page.on("requestfailed", request => {
		finish(request, request.failure()?.errorText === "net::ERR_ABORTED" ? undefined : "interrupted");
	});
	return {
		reset() {
			view = emptyReads();
		},
		warnings() {
			const issues = new Map(view.issues);
			for (const operation of view.pending.keys()) {
				if (!issues.has(operation)) issues.set(operation, "pending");
			}
			return Array.from(issues, ([operation, issue]) => describeIssue(operation, issue));
		},
	};
}
