const requestLead =
	/^(?:(?:please|also|now|(?:can|could|would|will) you|(?:i|we) (?:want|need|would like) (?:you )?to|(?:i|we)['’]d like (?:you )?to)\s+)+/i;
const toolLead =
	/^(?:use|call|invoke|run)\s+(?:the\s+)?(?:chrome console tool(?:\s+chrome_console)?|chrome(?: console)? plugin|chrome_console)(?:\s+(?:in|for)\s+(?:this|the)\s+(?:project|workspace))?\s+to\s+/i;
const openAction = /^(?:open|launch|go to|navigate to|pull up|bring up|show(?: me)?|display|take me to)\s+/i;
const inspectAction = /^(?:inspect|check|look at|take a look at|describe|what['’]s on|what is on)\s+/i;
const followAction = /^(?:follow|open|click(?: on)?|navigate to)\s+/i;
const closeAction = /^(?:close|dismiss|shut down|exit)\s+/i;
const subjectLead = /^(?:(?:the|my|our|current|active|open|selected)\s+)+/i;
const xcConsole = /^(?:(?:xc|f5 xc|f5 distributed cloud) console|console home)\b/i;
const chromeConsole = /^chrome console\b/i;
const auditLogs =
	/^(?:(?:last|past|previous) [a-z0-9 -]+? of (?:the )?)?(?:(?:xc|f5 xc|f5 distributed cloud) )?audit logs?\b/i;
const inChrome = /\b(?:in|using|with|through) (?:the )?(?:google )?chrome\b/i;
const nonConsoleTask = /\b(?:devtools|developer tools|network (?:capture|requests|traffic)|cors error|har export)\b/i;
const reference = /\b(?:url|address|link|shortcut|documentation|instructions)\b/i;
const auditRangeFollowup =
	/^(?:show(?: me)?|open|pull up|switch to|what about|how about)\s+(?:the )?(?:(?:last|past) (?:(?:24|twenty-four) hours?|(?:7|seven|30|thirty) days?|day|week|month))(?: (?:instead|this time))?[.!?]?$/i;

export function chromeConsoleFollowup(text: string, view?: string): "audit-logs" | undefined {
	if (view === "audit-logs" && auditRangeFollowup.test(text.trim().replace(requestLead, ""))) return view;
}

const inspectionLink = /\b(?:from|in) (?:the )?(?:current|last|latest|previous) (?:chrome console )?inspection\b/i;

/** Opening a page can justify acquiring the Chrome plugin. Session-only actions cannot. */
export function chromeConsoleOpenIntent(text: string): boolean {
	const specified = text.trim().replace(requestLead, "");
	const request = specified.replace(toolLead, "");
	if (!openAction.test(request) || nonConsoleTask.test(request)) return false;
	const target = request.replace(openAction, "").replace(subjectLead, "");
	return (
		!reference.test(target) &&
		(xcConsole.test(target) || (auditLogs.test(target) && (request !== specified || inChrome.test(target))))
	);
}

export function explicitChromeConsoleOpenIntent(text: string): boolean {
	return toolLead.test(text.trim().replace(requestLead, "")) && chromeConsoleOpenIntent(text);
}

/** An elided Audit Logs destination can share the preceding explicit open action. */
export function chromeConsoleAuditDestination(text: string): boolean {
	const subject = text.trim().replace(subjectLead, "");
	const match = auditLogs.exec(subject);
	return (
		match !== null &&
		!reference.test(subject) &&
		!nonConsoleTask.test(subject) &&
		/^(?:\s+(?:for|from|over)\s+(?:the\s+)?(?:past|last|previous)\s+[\w -]+)?[.!?]?$/i.test(
			subject.slice(match[0].length),
		)
	);
}

/** Match the requested Console operation without inferring a view, range or link argument. */
export function chromeConsoleIntent(text: string): boolean {
	const request = text.trim().replace(requestLead, "").replace(toolLead, "");
	const subject = (action: RegExp) =>
		action.test(request) ? request.replace(action, "").replace(subjectLead, "") : "";
	if (nonConsoleTask.test(request)) return false;

	const link = subject(followAction);
	if (/^link\b/i.test(link) && (inspectionLink.test(link) || /\bchrome console\b/i.test(link))) return true;

	if (chromeConsoleOpenIntent(text)) return true;

	const page = subject(inspectAction) || subject(closeAction);
	return (chromeConsole.test(page) || xcConsole.test(page)) && !reference.test(page);
}
