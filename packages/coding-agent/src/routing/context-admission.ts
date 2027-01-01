import { consoleQuestion } from "../internal-urls/console-question";
import { consoleInventoryIntent } from "../services/console-inventory-intent";
import {
	type ContextExecutionSnapshot,
	contextExecutionScope,
	isUnchangedConsoleExecution,
} from "../services/context-execution";
import {
	explicitHttpInventoryFollowupNamespace,
	routineHttpInventoryParaphrase,
} from "../services/http-load-balancer-intent";
import { quotaAdmissionSignal } from "../services/tenant-quota-intent";
import { sameTenantSessionBinding, type TenantSessionBinding } from "../services/tenant-session-binding";
import { requestsTlsAuditReview } from "../services/tls-audit-review";
import { preparedTlsAuditArguments, requestsTlsAudit } from "../services/tls-audit-target";
import { parseSignatureIntent } from "../services/waf-signatures";
import { prepareApplicationInventoryRead, requestsExplicitXcApi } from "../services/xcsh-api-paths";
import { prepareAuditActivity } from "../services/xcsh-audit-window";
import type { ContextStatus } from "../services/xcsh-context";
import type { SessionEntry } from "../session/session-manager";
import { mayRouteIam, prepareIamIntent } from "../session/xcsh-iam-intent";
import {
	analyzeCapabilityRequest,
	isChromeConsoleOperation,
	unquotedCapabilityText,
} from "./capability-classification";
import { nativeCallNeedsContext } from "./native-classifications";
import { mayResolveSupportList } from "./support-list-intent";
import { mayResolveSupportSummary } from "./support-summary-intent";
import { resolveTenantOverviewIntent } from "./tenant-overview-intent";
import { resolveXcContextIntent, xcContextTenant } from "./xc-context-classification";

export const contextRequiredMessage =
	"Select an authenticated F5 XC login profile with /login, then resubmit your request.";
export const contextChangedMessage =
	"The active F5 XC login profile or namespace changed. Resubmit the request in the intended scope.";
export const tenantReferenceChangedMessage =
	"The previous result belongs to a different F5 XC scope. Specify the resource again in the active login profile.";

export function authenticatedClassificationContext(
	status: ContextStatus | undefined,
	execution: ContextExecutionSnapshot,
): boolean {
	const env = execution.environment;
	const scope = contextExecutionScope(execution);
	return (
		status?.credentialSource === "context" &&
		status.authStatus === "connected" &&
		status.tokenHealth !== "expired" &&
		!!env.XCSH_API_TOKEN &&
		!!scope &&
		status.activeContextScope === scope &&
		status.activeContextName === env.XCSH_LOGIN_PROFILE &&
		!!status.activeContextTenant &&
		(status.activeManagedTenant ?? status.activeContextTenant) === xcContextTenant(execution) &&
		!!status.activeContextNamespace &&
		status.activeContextNamespace === env.XCSH_NAMESPACE
	);
}

export class ConversationContextError extends Error {}

/** Recheck authority for an operation admitted under a saved connection. */
export function contextAdmissionProblem(
	settings: Parameters<typeof isUnchangedConsoleExecution>[0],
	execution: ContextExecutionSnapshot,
	status: ContextStatus | undefined,
	readyAtAdmission: boolean,
): string | undefined {
	if (!readyAtAdmission) return contextRequiredMessage;
	if (!isUnchangedConsoleExecution(settings, execution)) return contextChangedMessage;
	return authenticatedClassificationContext(status, execution) ? undefined : contextRequiredMessage;
}

const toolRequest =
	/^(?:please\s+)?(?:(?:can|could|would) you\s+)?(?:call|invoke|run|execute|use|using|with)\s+(?:(?:only|exactly)\s+)?(?:the\s+)?(?:tool\s+)?[\x60"']?([a-z][\w-]*)[\x60"']?(?=\s|[.,!?;]|$)/i;
const tenantResources =
	/\b(?:origin pools?|(?:http[s]? |tcp |xc |configured )?load balancers?|health[ -]?checks?|(?:app|application|xc) firewalls?|(?:XC|tenant|namespace) (?:resources?|inventory|configuration|settings|users|roles|quotas?|access)|tenant quotas?|pending (?:domain |dns )?validation challenges?|domain challenges?|role bindings|service credentials|application inventory|support (?:cases?|tickets?)|managed tenants|audit (?:logs?|activity)|(?:my|our|open|closed) tickets|which (?:of (?:my|our) )?tickets|blindfold(?: keys?| certificates?))\b/i;
const scopeWords =
	/\b(?:my|our|active|selected|current|this|configured|existing)\b|\b(?:in|from|under|across) (?:the )?(?:tenant|namespace)\b/i;
const operational =
	/\b(?:list|show|read|get|compare|summarize|inspect|describe|find|check|count|display|open|audit|review|verify|create|delete|configure|change|update|add|remove|edit|fetch|look up|pull up|how (?:many|much)|which|who|what)\b/i;
const foreignScope = /\b(?:github|gitlab|salesforce|jira|aws support|azure support)\b/i;
const instructions = /^(?:please\s+)?(?:explain|define|how (?:can|do|does|should)|what (?:is|are))\b/i;
const illustrative = /\b(?:examples?|samples?|hypothetical)\b/i;

function clauseNeedsContext(text: string, branch: readonly SessionEntry[]): boolean {
	if (explicitHttpInventoryFollowupNamespace(text)) return true;
	const explicitTool = toolRequest.exec(text)?.[1]?.toLowerCase();
	const plain = unquotedCapabilityText(text).trim();
	if (explicitTool === "tls_audit") {
		const subject = text.replace(toolRequest, "").replace(/^\s*(?:tool\s+)?(?:to\s+)?/i, "");
		const args = preparedTlsAuditArguments(subject, branch);
		return !(args.endpoint || args.originEndpoint) || nativeCallNeedsContext(explicitTool, args);
	}
	if (explicitTool === "xcsh_console")
		return !/^\s*(?:tool\s+)?(?:to\s+)?(?:search|look up)\b/i.test(text.replace(toolRequest, ""));
	if (explicitTool === "waf_signatures") {
		const subject = text.replace(toolRequest, "").replace(/^\s*(?:tool\s+)?(?:to\s+)?/i, "");
		const query = parseSignatureIntent(subject);
		return !query || nativeCallNeedsContext(explicitTool, { ...query });
	}
	if (explicitTool === "xcsh_backup" && /^\s*(?:tool\s+)?(?:to\s+)?verify\b/i.test(text.replace(toolRequest, "")))
		return false;
	if (explicitTool === "xcsh_blindfold" && /\boffline\b/i.test(plain)) return false;
	if (
		/\b(?:WAF|signature)\b/i.test(plain) &&
		/\b(?:my|our|configured|attached|observed)\b/i.test(plain) &&
		/\b(?:application|policy|coverage|request|enforcement)\b/i.test(plain)
	)
		return true;
	if (explicitTool && nativeCallNeedsContext(explicitTool, {})) return true;
	if (!plain || isChromeConsoleOperation(text)) return false;
	if (/\b(?:terraform|hcl)\b/i.test(plain) && !scopeWords.test(plain)) return false;
	if (
		/^\s*(?:read|open|use|call|invoke)\b.*\bxcsh:\/\/(?:api-spec\/|api-tool-reference|terraform-workflow|docs\/|console\/)/i.test(
			text,
		)
	)
		return false;

	// The schema itself is public. A separate live read still needs its own admission.
	if (
		/\b(?:schema|API spec(?:ification)?s?)\b/i.test(plain) &&
		!requestsExplicitXcApi(plain) &&
		!/\b(?:actual|live|(?:my|our|active|selected) (?:XC )?(?:tenant|namespace|configuration)|in namespace)\b/i.test(
			plain,
		)
	)
		return false;

	const console = consoleQuestion(text);
	if (console && ("inventory" in console || ("query" in console && console.query.action === "link"))) return true;
	if (console) return false;
	if (/\bblindfold\b/i.test(plain) && /\b(?:seal|encrypt|rotate|inspect|create|delete)\b/i.test(plain))
		return !/\boffline\b/i.test(plain);
	const scope = resolveXcContextIntent(plain, "unbound");
	if (scope?.kind === "status") return false;
	if (scope?.kind === "conflict" || scope?.kind === "managed-tenants") return true;
	const iam = prepareIamIntent(text);
	if (iam && "message" in iam && /\bread-only\b/i.test(iam.message)) return false;
	if (
		(instructions.test(plain) || illustrative.test(plain)) &&
		!scopeWords.test(plain) &&
		!/\b(?:configured for|configured on|configured in)\b/i.test(plain)
	)
		return false;

	if (
		requestsTlsAudit(plain, branch) ||
		(/\b(?:tls|pqc|mtls|hsts|certificate)\b/i.test(plain) && requestsTlsAudit(text, branch))
	) {
		const args = preparedTlsAuditArguments(text, branch);
		return !(args.endpoint || args.originEndpoint) || nativeCallNeedsContext("tls_audit", args);
	}
	const inventory = consoleInventoryIntent(text);
	if (inventory && inventory.kind !== "clarify") return true;
	return !!(
		requestsTlsAuditReview(text) ||
		requestsExplicitXcApi(plain) ||
		/\b(?:GET|POST|PUT|PATCH|DELETE)\s+(?:\/api\/(?:config|data|web)|https?:\/\/\S+\/api\/(?:config|data|web))\b/i.test(
			plain,
		) ||
		prepareApplicationInventoryRead(text) ||
		routineHttpInventoryParaphrase(text) ||
		resolveTenantOverviewIntent(text) ||
		prepareAuditActivity(text, Date.now()) ||
		(iam && "queries" in iam) ||
		mayRouteIam(text) ||
		(!foreignScope.test(plain) &&
			(mayResolveSupportList(text) ||
				mayResolveSupportSummary(text) ||
				(operational.test(plain) && (tenantResources.test(plain) || quotaAdmissionSignal(plain)))))
	);
}

export function referencesPreviousResult(question: string): boolean {
	return /^\s*(?:(?:and|now)\s+)?(?:what about|how about|same|continue|again|(?:show|check|open|inspect|read|describe|summarize) (?:me )?(?:that|those|it|them|the (?:first|next|previous)))\b/i.test(
		question,
	);
}

/** A fully specified list can restart in the verified namespace of the same tenant. */
export function canReadFreshHttpInventory(
	question: string,
	verifiedNamespace: string | undefined,
	verifiedBinding: TenantSessionBinding | undefined,
	branch: readonly SessionEntry[],
	resultIndex: number,
): boolean {
	const namespace = explicitHttpInventoryFollowupNamespace(question);
	if (!namespace || namespace !== verifiedNamespace) return false;
	const previous = branch.slice(0, resultIndex).findLast(entry => entry.type === "login_change");
	const changes = branch.slice(resultIndex + 1).filter(entry => entry.type === "login_change");
	return (
		sameTenantSessionBinding(previous?.loginBinding, verifiedBinding) &&
		changes.at(-1)?.namespace === namespace &&
		changes.every(entry => sameTenantSessionBinding(verifiedBinding, entry.loginBinding))
	);
}

export function contextRequiredClauses(question: string, branch: readonly SessionEntry[] = []): readonly number[] {
	return analyzeCapabilityRequest(question, false, true).clauses.flatMap(clause =>
		clauseNeedsContext(clause.positive.replace(/^(?:please\s+)?also\s+/i, ""), branch) ? [clause.id] : [],
	);
}
