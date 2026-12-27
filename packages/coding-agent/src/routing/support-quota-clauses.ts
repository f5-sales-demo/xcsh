import { analyzeCapabilityRequest } from "./capability-classification";

const support = /\b(?:(?:support )?(?:tickets?|cases?)|support requests?)\b/i;
const quota = /\b(?:quotas?|headroom|capacity|configured limits?)\b/i;
const dependency =
	/\b(?:based on|depending on|us(?:e|ing) (?:that|its|these|those)|mentioned (?:in|there)|from (?:that|the) (?:case|ticket)|if so)\b/i;

export function supportQuotaClauses(question: string) {
	const { clauses } = analyzeCapabilityRequest(question);
	const parts = clauses.map(({ text }) => ({
		text: text.replace(/^(?:also|then)\s+/i, ""),
		domain:
			support.test(text) && !quota.test(text)
				? "support"
				: quota.test(text) && !support.test(text)
					? "quota"
					: undefined,
	}));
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
