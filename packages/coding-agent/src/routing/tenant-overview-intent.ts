export function isTenantOverviewRequest(text: string): boolean {
	return /^(?:please )?(?:(?:show|give) me (?:the )?(?:information|details|an overview) (?:about|on|of) (?:the |my |our )?(?:current |active )?tenant|tell me about (?:the |my |our )?(?:current |active )?tenant|(?:show (?:me )?(?:the )?)?(?:current |active )?tenant overview)[.!?]?$/i.test(
		text.trim().replace(/\s+/g, " "),
	);
}
