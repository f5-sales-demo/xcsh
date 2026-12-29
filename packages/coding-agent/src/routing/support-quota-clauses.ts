import { analyzeCapabilityRequest } from "./capability-classification";
import { prepareSupportWorkflow } from "./support-chat-workflow";

const support = /\b(?:(?:support )?(?:tickets?|cases?)|support requests?)\b/i;
const quota = /\b(?:quotas?|headroom|capacity|configured limits?)\b/i;
const dependency =
	/\b(?:based on|depending on|us(?:e|ing) (?:that|its|these|those)|mentioned (?:in|there)|from (?:that|the) (?:case|ticket)|if so)\b/i;

export function supportQuotaClauses(question: string) {
	const { clauses } = analyzeCapabilityRequest(question);
	const parts = clauses.map(({ text }) => {
		const input = text.replace(/^(?:also|then)\s+/i, "");
		const workflow = prepareSupportWorkflow(input);
		return {
			text: input,
			domain:
				workflow || (support.test(input) && !quota.test(input))
					? "support"
					: quota.test(input) && !support.test(input)
						? "quota"
						: undefined,
		};
	});
	if (!parts.some(part => part.domain === "support") || !parts.some(part => part.domain === "quota")) {
		// A dependency may keep both domains in one clause. Leave its interpretation to the router.
		if (!support.test(question) || !quota.test(question) || !dependency.test(question)) return;
		return { clauses: parts, independent: false };
	}
	return {
		clauses: parts,
		independent: parts.length === 2 && parts.every(part => part.domain) && !dependency.test(question),
	};
}
