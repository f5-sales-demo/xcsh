import { createHash } from "node:crypto";
import type { SessionEntry } from "../session/session-manager";
import type { ContextExecutionSnapshot } from "./context-execution";
import { type LiveAudit, parseAuditEndpoint, type TlsAuditReport } from "./tls-audit";

type ResourceRevision = { target: string; uid: string; version: string };

export interface ListenerRevision {
	tenant: string;
	loadBalancer: ResourceRevision;
	certificates: (ResourceRevision & { path: string })[];
}

type ListenerBinding = ListenerRevision & {
	apiScope: string;
	configurationKey: string;
	authorities: string[];
};

export interface ListenerCapture {
	sessionId: string;
	capturedAt: string;
	binding: ListenerBinding;
}

export interface ReusedListenerEvidence extends ListenerCapture {
	sourceEntryId: string;
	observations: LiveAudit[];
}

/** Allow a policy or certificate revision change while preserving the failed audit's target and scope. */
export function sameRemediationListener(before: ListenerBinding, after: ListenerBinding | undefined): boolean {
	return (
		!!after &&
		before.apiScope === after.apiScope &&
		before.tenant === after.tenant &&
		before.loadBalancer.uid === after.loadBalancer.uid &&
		before.loadBalancer.target === after.loadBalancer.target &&
		JSON.stringify(before.authorities) === JSON.stringify(after.authorities)
	);
}

export function verifiedListenerRead(report: TlsAuditReport): boolean {
	const config = report.configuration;
	const read = report.configurationRequests?.[0];
	return (
		!!config &&
		read?.status === 200 &&
		read.path.endsWith(`/namespaces/${config.target.replace("/", "/http_loadbalancers/")}`)
	);
}

export function bindListenerEvidence(
	report: TlsAuditReport,
	execution: ContextExecutionSnapshot,
	configurationKey: string,
): ListenerBinding | undefined {
	const apiUrl = execution.environment.XCSH_API_URL;
	const config = report.configuration;
	const revision = config?.listenerRevision;
	if (!apiUrl || !URL.canParse(apiUrl) || !revision || !verifiedListenerRead(report)) return;
	const url = new URL(apiUrl);
	const tenant = report.configurationScope?.tenant;
	if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash || !tenant) return;
	const authorities = config.probeEndpoints?.map(endpoint => parseAuditEndpoint(endpoint).authority).sort();
	if (!authorities?.length || authorities.length !== config.configurationDomains?.length) return;
	const apiScope = createHash("sha256")
		.update(
			JSON.stringify([url.origin, url.pathname.replace(/\/+$/, ""), tenant, execution.delegatedTenant?.tenantId]),
		)
		.digest("hex");
	return { ...revision, apiScope, configurationKey, authorities };
}

export function reuseListenerEvidence(
	branch: readonly SessionEntry[],
	question: string,
	sessionId: string,
	binding: ListenerBinding,
): ReusedListenerEvidence | undefined {
	const turn = branch.findLastIndex(
		entry =>
			entry.type === "message" &&
			entry.message.role === "user" &&
			(!entry.message.attribution || entry.message.attribution === "user"),
	);
	const entry = branch[turn];
	if (entry?.type !== "message" || entry.message.role !== "user") return;
	const content = entry.message.content;
	const prompt =
		typeof content === "string"
			? content
			: content.flatMap(item => (item.type === "text" ? [item.text] : [])).join("\n");
	if (prompt.trim() !== question) return;

	const context = branch.findLastIndex(entry => entry.type === "context_change");
	for (let index = turn - 1; index > context; index--) {
		const entry = branch[index]!;
		if (
			entry.type !== "message" ||
			entry.message.role !== "toolResult" ||
			entry.message.isError ||
			entry.message.toolName !== "tls_audit"
		)
			continue;
		const prior = entry.message.details as TlsAuditReport | undefined;
		if (
			prior?.schemaVersion !== 1 ||
			prior.configuration?.target !== binding.loadBalancer.target ||
			!prior.listenerBatch?.targets.length
		)
			continue;

		// The latest fresh attempt supersedes older captures, including when it was incomplete.
		const capture = prior.listenerCapture;
		const observed = prior.live;
		const timestamp = Date.parse(capture?.capturedAt ?? "");
		if (
			capture?.sessionId !== sessionId ||
			!Number.isFinite(timestamp) ||
			timestamp > Date.now() ||
			JSON.stringify(capture.binding) !== JSON.stringify(binding) ||
			!verifiedListenerRead(prior) ||
			prior.listenerBatch.remaining.length ||
			!Array.isArray(observed) ||
			observed.length !== binding.authorities.length ||
			JSON.stringify(observed.map(row => row.target).sort()) !== JSON.stringify(binding.authorities) ||
			observed.some(
				row =>
					row.scope !== "Client to listener" ||
					!row.addresses?.some(address =>
						address.handshakes?.some(
							handshake => handshake.status === "negotiated" || handshake.status === "rejected",
						),
					),
			)
		)
			return;
		return { ...capture, sourceEntryId: entry.id, observations: observed };
	}
}
