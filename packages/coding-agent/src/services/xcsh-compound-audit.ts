import { declaredAuditNamespace, declaredAuditWindow, splitAuditContext } from "./xcsh-audit-context";
import { auditNamespaceError } from "./xcsh-audit-history";

const NAME = "[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?";
const OBJECT = `[\x60'"]?(${NAME})[\x60'"]?`;
const SCOPE = `(?: in (?:the )?namespace ${OBJECT})?`;
const CURRENT_POOL = new RegExp(
	`^show (?:me )?which (?:origin )?pool (?:the )?${OBJECT} (?:(http|tcp) )?load balancer uses (?:now|currently)${SCOPE}[.!?]$`,
	"i",
);
const CURRENT_TYPED_POOL = new RegExp(
	`^show (?:me )?which (?:origin )?pool (?:the )?(http|tcp) load balancer (?:named )?${OBJECT} uses (?:now|currently)${SCOPE}[.!?]$`,
	"i",
);
const HISTORICAL_POOL =
	/^(?:is there (?:recorded |audit )?evidence (?:that )?it (?:used|referenced) (?:the same|that) (?:origin )?pool|which (?:origin )?pool did it use) during (?:the )?([a-z][a-z -]{0,30})[?!.]?$/i;
/** Keep current and recorded pool reads attached to one named HTTP load balancer. */
export function compoundAuditRequest(question?: string, activeNamespace?: string) {
	const request = question && splitAuditContext(question, 2);
	if (!request) return;
	const { context, clauses } = request;
	const current = CURRENT_POOL.exec(clauses[0]!);
	const typed = CURRENT_TYPED_POOL.exec(clauses[0]!);
	const historical = HISTORICAL_POOL.exec(clauses[1]!);
	if ((!current && !typed) || !historical) return;
	const name = current?.[1] ?? typed?.[2];
	const requestedKind = (current?.[2] ?? typed?.[1])?.toLowerCase();
	const explicitNamespace = (current?.[3] ?? typed?.[3])?.toLowerCase();
	const namespace = explicitNamespace ?? declaredAuditNamespace(context) ?? activeNamespace;
	if (!namespace || auditNamespaceError(namespace) || !name || name !== name.toLowerCase()) return;
	const kinds = (["http", "tcp"] as const).filter(kind => !requestedKind || kind === requestedKind);
	return {
		namespace,
		name,
		window: declaredAuditWindow(context, historical[1]!),
		probes: kinds.map(kind => ({
			kind: `${kind}_loadbalancer` as const,
			path: `/api/config/namespaces/${namespace}/${kind}_loadbalancers/${name}`,
		})),
	};
}
