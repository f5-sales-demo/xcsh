import {
	compareSupportTime,
	type SupportCase,
	type SupportComment,
	type SupportDetail,
	type SupportFilter,
	type SupportReplyText,
	type SupportResult,
	type SupportThread,
	supportPriorities,
	supportUtcTimestamp,
} from "./xcsh-support";
import { type SupportAnalysis, supportTargetLabel } from "./xcsh-support-analysis";
import { supportVerificationLines } from "./xcsh-support-verification";

function fields(entries: Record<string, string | undefined>, showMissing = false): string[] {
	return Object.entries(entries).flatMap(([label, value]) =>
		value || showMissing ? [`${label}: ${value ?? "Unavailable"}`] : [],
	);
}

export function supportCasePriorityLabel(priority: string): string {
	const known = supportPriorities.find(entry => entry.label === priority || entry.value === priority);
	return known?.label.split(" (", 1)[0] ?? priority;
}

export function supportCaseLines(detail: SupportDetail): string[] {
	const { case: item } = detail;
	return fields(
		{
			"Provider case ID": item.caseId,
			"XC object name": item.objectName,
			Subject: item.subject,
			Workspace: item.workspace,
			Namespace: item.namespace,
			Type: item.type,
			Topic: item.topic,
			Priority: item.priority && supportCasePriorityLabel(item.priority),
			Created: item.createdAt,
			Author: item.author,
			Status: item.status,
			Updated: item.updatedAt,
		},
		true,
	);
}

const supportBoilerplate = [
	/\bUSA\/Canada:\s*\+1[-\s]888[-\s]882[-\s]7535(?:\s*\(888-88-ASKF5\))?\s*\|\s*INT:\s*\+800[-\s]?275435(?:\s*\(800-ASK-4-F5\))?(?:[ \t]*(?:\r?\n[ \t]*)*Working[ \t]+Hours:[ \t]*[^\r\n]*)?/gi,
	/\bWorking\s+Hours:\s*Sunday\s*[-–—]\s*Thursday\s+8:00\s*[-–—]\s*5:00\s+EST\b/gi,
	/\bIf\s+this\s+issue\s+is\s+(?:urgent|critical)\s*,?\s+or\s+(?:a\s+)?response\s+is\s+requested\s+outside\s+my\s+working\s+hours\s*,?\s+please\s+call\s+F5\s+Support(?:\s+[\w-]+)?\s+directly(?:\s+to\s+speak\s+with\s+a\s+Support\s+Engineer)?[.!]/gi,
	/\bF5\s+appreciates\s+your\s+feedback\.\s*Please\s+take\s+the\s+time\s+to\s+fill\s+out\s+the\s+survey\s+request\s+sent\s+when\s+your\s+case\s+closes\.\s*Thank\s+you\s+in\s+advance!/gi,
	/^[^\r\n]*\b(?:PTO|paid[ \t]+time[ \t]+off)\b[^\r\n]*(?=\r?$)/gim,
	/^[ \t]*(?:I[ \t]+)?Hope[ \t]+you[ \t]+are[ \t]+doing[ \t]+well[,!.]?[ \t]*(?=\r?$)/gim,
	/\bIf\s+you\s+require\s+immediate\s+(?:assistance|support)\s*,?\s+please\s+call\s*F5\s+Support\s+directly\s+to\s+speak\s+with\s+a\s+Support\s*Engineer[.!](?=\s|$)/gi,
];

const emailReference = String.raw`\bref:![a-z0-9]+\.![a-z0-9]+:ref\b`;
const supportEmailReference = new RegExp(
	String.raw`[ \t]*(?:\[[ \t]*${emailReference}[ \t]*\]|${emailReference})`,
	"gi",
);

const originalMessageDivider =
	/[-–—]{5,}[ \t]*Original[ \t]+Message[ \t]*[-–—]{5,}|^[ \t]*[-–—]{10,}[ \t]*\r?\n\s*From:[^\r\n]*\r?\n\s*Sent:[^\r\n]*\r?\n\s*To:[^\r\n]*\r?\n(?:\s*Cc:[^\r\n]*\r?\n)?\s*Subject:/im;

const signatureImageDescription =
	/(^[ \t]*[-–—]{2,3}[ \t]*\r?\n(?:[ \t]*\r?\n)*)[ \t]*\[[^[\]]*?\bDescription\s+automatically\s+generated[.!]?\s*\][ \t]*(?:\r?\n|$)/gim;

const supportCourtesyPhrases = [
	/thank\s+you\s+for\s+(?:contacting|reaching\s+out\s+to)\s+(?:the\s+)?F5\s+Distributed\s+Cloud\s+(?:Support(?:\s+Team)?|SOC\s+Team)/,
	/an\s+engineer\s+will\s+take\s+ownership\s+of\s+(?:this\s+case|your\s+case)\s+and\s+will\s+review\s+it\s+promptly/,
	/if\s+you\s+have\s+any\s+additional\s+information\s+or\s+believe\s+any\s+details\s+are\s+missing\s+from\s+your\s+initial\s+email,?\s+please\s+let\s+us\s+know/,
	/please,?\s+let\s+(?:me|us)\s+know\s+if\s+anything\s+else\s+is\s+needed/,
	/(?:thank\s+you|thanks)\s+for\s+understanding/,
	/i\s+look\s+forward\s+to\s+working\s+with\s+you\s+to\s+ensure\s+a\s+timely\s+and\s+effective\s+resolution\s+of\s+this\s+case/,
	/(?:i\s+)?hope\s+(?:you(?:\s+are|['’]re)\s+(?:doing\s+)?(?:well|good)|this\s+message\s+finds\s+you\s+well)/,
	/(?:(?:thank\s+you|thanks)\s+for|(?:we|i)\s+appreciate)\s+your\s+(?:continued\s+)?(?:patience|understanding|cooperation)(?:\s+and\s+(?:patience|understanding|cooperation))?/,
	/if\s+you\s+have\s+(?:any\s+)?(?:questions|concerns|additional\s+information\s+to\s+share)(?:\s+or\s+(?:questions|concerns|additional\s+information\s+to\s+share))?\s*,?\s+(?:please\s+)?(?:don['’]t|do\s+not)\s+hesitate\s+to\s+(?:reply\s+to\s+this\s+email|reach\s+out|contact\s+(?:me|us))/,
	/please,?\s+let\s+(?:me|us)\s+know\s+if\s+you\s+need\s+(?:any\s+)?(?:(?:further|more|additional)\s+)?(?:assistance|help|information)(?:\s+or\s+additional\s+information|\s+with\s+this\s+(?:case|ticket)\s+and\s+we\s+will\s+(?:be\s+happy\s+to|gladly)\s+help(?:\s+out)?)?/,
	/please\s+(?:don['’]t|do\s+not)\s+hesitate\s+to\s+get\s+in\s+touch\s+if\s+there(?:['’]s|\s+is)\s+anything\s+we\s+can\s+do\s+to\s+help/,
	/(?:thank\s+you|thanks),?\s+and\s+(?:i|we)\s+look\s+forward\s+to\s+(?:your\s+(?:response|reply)|hearing\s+from\s+you)/,
];
const courtesySentence = new RegExp(
	String.raw`(?:^|(?<=[.!?][\p{Zs}\t]))[\p{Zs}\t]*(?:${supportCourtesyPhrases.map(phrase => phrase.source).join("|")})(?:[.!?](?=\s|$)|(?=[\p{Zs}\t]*(?:\r?\n[\p{Zs}\t]*\r?\n|(?![\s\S]))))[\p{Zs}\t]*`,
	"gimu",
);
const supportCourtesySignoff =
	/^[\p{Zs}\t]*(?:(?:best|kind|warm|thanks[\p{Zs}\t]+(?:and|&))[\p{Zs}\t]+)?regards[,!.]?[\p{Zs}\t]*(?:\r?\n|$)/gimu;
const supportLeadingGreeting =
	/^[\p{Zs}\t\r\n]*(?:[Hh](?:ello|i)|[Dd]ear)(?:(?:[\p{Zs}\t]+\p{Lu}[\p{L}\p{M}.'’\p{Pd}]*){1,5}|[\p{Zs}\t]+(?:team|all|there|everyone|\{\{\{Recipient\.FirstName\}\}\}))?[,!](?:[\p{Zs}\t]*(?:\r?\n|$)|[\p{Zs}\t]+)/u;
const unpunctuatedSupportGreeting = /^[\p{Zs}\t\r\n]*(?:hi|hello)[\p{Zs}\t]+([^\r\n]+?)\r?\n/iu;
const supportStatusFooter =
	/^[ \t]*for\s+(?:the\s+)?latest\s+status\s+updates?,?\s+please\s+visit\s+https?:\/\/(?:www\.)?f5cloudstatus\.com\/?[.!]?[ \t]*(?:\r?\n|$)/gim;

const solvedNotice =
	/Your request #\d+ has been marked solved\. To reopen this request, you may reply to this email\.$/;
const recipientName =
	/^\p{Lu}[\p{L}\p{M}.'’-]*(?:[ \t]+(?:\p{Lu}[\p{L}\p{M}.'’-]*|al|bin|da|de|del|di|dos|du|la|le|ten|ter|van|von)){1,5},?$/u;

function splitSolvedNotice(text: string, caseAuthor?: string): { recipient: string; notice: string } | undefined {
	const match = solvedNotice.exec(text.trimEnd());
	if (!match) return;
	const recipient = text.slice(0, match.index).trim();
	if (!recipient || recipient === caseAuthor?.trim() || recipientName.test(recipient))
		return { recipient, notice: match[0] };
}

function cleanSupportReply(text: string): string {
	const quote = text.search(originalMessageDivider);
	const current = restoreAutomatedReminderLayout(quote < 0 ? text : text.slice(0, quote));
	return supportBoilerplate
		.reduce((reply, line) => reply.replace(line, ""), current)
		.replace(supportCourtesySignoff, "")
		.replace(signatureImageDescription, "$1")
		.replace(supportEmailReference, "");
}

const supportMailerRecipient = "{{{Recipient.FirstName}}}";

function supportFirstName(name?: string): string | undefined {
	if (!name) return;
	const [namePart, givenNames] = name.split(",", 2);
	const reversedName = givenNames?.trim();
	const fullName = reversedName && !/^(?:jr|sr|ii|iii|iv)\.?$/i.test(reversedName) ? reversedName : namePart;
	const firstName = fullName?.split(/\s+/u, 1)[0];
	return firstName && /^[\p{L}][\p{L}\p{M}.'’\p{Pd}]*$/u.test(firstName) ? firstName : undefined;
}

/** Render the reply and fill remaining mailer placeholders from the case author. */
export function supportReplyBody(text: string, caseAuthor?: string): string {
	const author = caseAuthor?.trim();
	const firstName = supportFirstName(author);
	const reply = cleanSupportReply(text).replace(supportLeadingGreeting, "");
	const greeting = unpunctuatedSupportGreeting.exec(reply);
	const addressee = greeting?.[1]?.trim();
	const body = (
		greeting && [author, firstName, supportMailerRecipient].includes(addressee)
			? reply.slice(greeting[0].length)
			: reply
	)
		.replace(supportStatusFooter, "")
		.replace(courtesySentence, "");
	const rendered = body === text ? text : body.replace(/(\r?\n)(?:[\p{Zs}\t]*\r?\n){2,}/gu, "$1$1").trim();
	const solved = splitSolvedNotice(rendered, caseAuthor);
	if (solved?.recipient) return `${solved.recipient}\n\n${solved.notice}`;
	return firstName ? rendered.replaceAll(supportMailerRecipient, () => firstName) : rendered;
}

function compactSupportEmail(text: string): string {
	return text.toLowerCase().replace(/[‘’]/g, "'").replace(/\s+/g, "");
}

const automatedReminderHeader =
	/^(\s*This\s+is\s+an\s+automated\s+email\s+from\s+(?:the\s+)?F5\s*Distributed\s+Cloud\s+Support\s+team\s+regarding\s+ticket\s+#\s*\d+[.!]?)[ \t]*(?=(?:Hello|Hi)[ \t])/i;
const automatedReminderGreeting =
	/^((?:Hello|Hi)[ \t]+(?:\{\{\{Recipient\.FirstName\}\}\}|[\p{L}][\p{L}\p{M}.'’\p{Pd} \t]{0,70}?)[,.!]?)[ \t]*(?=We[ \t]*(?:just[ \t]*)?wanted[ \t]*to)/imu;
const automatedReminderParagraph =
	/([.!?])[ \t]*(?=Your\s*satisfaction\s*is\s*our\s*top\s*priority|Please,?\s*feel\s*free\s*to\s*reply|We\s*genuinely\s*appreciate|If\s*we\s*do\s*not\s*hear\s*back\s*from\s*you|(?:Best|Kind|Warm)\s+regards[,.!])/gi;
const automatedReminderSignoff =
	/((?:Best|Kind|Warm)\s+regards[,.!])[ \t]*(?=The\s+F5\s*Distributed\s+Cloud\s+Support\s+team)/gi;

function isAutomatedSupportReminder(email: string): boolean {
	return (
		/^thisisanautomatedemailfrom(?:the)?f5distributedcloudsupportteamregardingticket/.test(email) &&
		((email.includes("haven'treceivedaresponsefromyou") && email.includes("movingthisticketintoasolvedstate")) ||
			(email.includes("ifwedonothearbackfromyou") && email.includes("willmarkthisticketassolved")))
	);
}

/** Restore missing separators at known paragraph boundaries in the provider's flattened reminder. */
function restoreAutomatedReminderLayout(text: string): string {
	if (
		!/^\s*This\s+is\s+an\s+automated\s+email\b/i.test(text) ||
		!isAutomatedSupportReminder(compactSupportEmail(text))
	)
		return text;
	return text
		.replace(automatedReminderHeader, "$1\n\n")
		.replace(automatedReminderGreeting, "$1\n\n")
		.replace(automatedReminderParagraph, "$1\n\n")
		.replace(automatedReminderSignoff, "$1\n");
}

const distributedCloudFollowUp = compactSupportEmail(`
	We wanted to follow up as we haven’t heard back from you regarding this case. Could you please let us know
	if the issue has been resolved or if there’s anything else we can assist you with?
	If you still need support, feel free to share an update, and we’ll be happy to help.
	Looking forward to your response!
`);

const closureConfirmationRequest =
	/^please\s+let\s+(?:us|me)\s+know\s+if\s+(?:anything\s+else\s+is\s+needed\s+or\s+confirm\s+if\s+we\s+can\s+proceed\s+with\s+the\s+soft\s+closure\s+of\s+this\s+request\s+if\s+no\s+further\s+actions\s+are\s+required|you\s+need\s+anything\s+else\s+from\s+our\s+side\s+or\s+if\s+we\s+can\s+proceed\s+with\s+closing\s+this\s+case)[.!?](?=\s|$)/i;

const distributedCloudClose = compactSupportEmail(`
	You will still be able to re-open it by responding to this email within two days or you can feel free
	to open a new case if you don't need additional help within those two days.
`);
const closingSalutation = /^thanksforthe(?:confirmation|update)[.!]wewillproceedto(?:soft)?closethiscase\./;
const supportEmailSignoff =
	/^(?:(?:best|thanksand)?regards[,!.]?)?(?:[\p{L}\p{M}.'-]+\|(?:(?:security|technical|distributedcloud)?supportengineer(?:[1-3]|i{1,3})?|managedsecurityservicesengineer[ivx]*))?$/u;

function matchesSupportEmail(text: string, body: string): boolean {
	return text.startsWith(body) && supportEmailSignoff.test(text.slice(body.length));
}

function matchesClosureConfirmation(text: string): boolean {
	const body = text.replace(supportLeadingGreeting, "").trimStart();
	const notice = closureConfirmationRequest.exec(body);
	if (!notice) return false;
	const footer = body.slice(notice[0].length).trim();
	if (!footer) return true;

	// Support may sign with a short first name before its full engineer signature.
	const lines = footer
		.split(/\r?\n/)
		.map(line => line.trim())
		.filter(Boolean);
	const signature = lines.pop();
	if (!signature?.includes("|") || lines.length > 1 || !supportEmailSignoff.test(compactSupportEmail(signature)))
		return false;
	const signer = signature.split("|", 1)[0]?.trim();
	if (!signer || !recipientName.test(signer)) return false;
	const [shortName] = lines;
	return !shortName || supportFirstName(signer)?.toLowerCase().startsWith(shortName.toLowerCase()) === true;
}

export function supportReplyDisclosureLabel(text: string, author?: string, caseAuthor?: string): string | undefined {
	const sender = author?.trim().toLowerCase();
	if (sender === "sdc support" && splitSolvedNotice(text, caseAuthor)) return "Solved";
	const email = compactSupportEmail(text);
	if (isAutomatedSupportReminder(email)) return "RSVP Reminder";
	if (sender !== "distributed cloud") return;
	const message = email.replace(/^hi[\p{L}\p{M}.'-]+,/u, "");
	if (matchesSupportEmail(message, distributedCloudFollowUp) || matchesClosureConfirmation(text))
		return "RSVP Reminder";
	const closure = closingSalutation.exec(message);
	if (
		closure &&
		matchesSupportEmail(message.slice(closure[0].length).replace("reopenit", "re-openit"), distributedCloudClose)
	)
		return "Case Closed";
}

const caseOpeningSalutation =
	/^(?:hi|hello)[\p{L}\p{M}.'-]*,(?:ihopethismessagefindsyouwell\.)?thankyoufor(?:contacting|reachingoutto)(?:the)?f5distributedcloud(?:support(?:team)?|[a-z]{3}team)(?:toassistyou)?[.!]/u;
const caseOpeningBodies = [
	`
		We've received your request and will review it promptly. If you have any additional
		information or believe any details are missing from your initial email, please let us know.
		We appreciate your patience. An engineer will take ownership of this and will get back to you as soon as possible.
	`,
	`
		An engineer will take ownership of this case and will review it promptly. If you have any additional
		information or believe any details are missing from your initial email, please let us know.
	`,
	`
		We have received your request and will review it shortly. If you have any additional information to share,
		or if you believe any details were missing from your initial message, please feel free to let us know.
		We appreciate your patience. An engineer will take ownership of your request and will get back to you as soon as possible.
	`,
	`
		We have received your request and will review it promptly. If you have any additional information to share
		or feel that any details may be missing from your initial message, please don't hesitate to let us know.
		We appreciate your patience, and one of our engineers will take ownership of your case and get back to you as soon as possible.
	`,
].map(compactSupportEmail);
const caseOpeningSignatureFooter = /(?:😄|forlateststatusupdatespleasevisithttps:\/\/www\.f5cloudstatus\.com\/?)$/;

function isCaseOpeningAcknowledgment(comment: SupportComment, text = comment.text): boolean {
	if (comment.author?.trim().toLowerCase() !== "distributed cloud" || !text || comment.attachments > 0) return false;
	// Match the complete opening template before removing courtesy sentences.
	const body = compactSupportEmail(cleanSupportReply(text));
	const salutation = caseOpeningSalutation.exec(body);
	if (!salutation) return false;
	const acknowledgment = body
		.slice(salutation[0].length)
		.replace(/^(?:i)?hopeyouaredoingwell[,!.]/, "")
		.replace(
			/^we'vereceivedyourrequestandwewillreviewitpromptly\./,
			"we'vereceivedyourrequestandwillreviewitpromptly.",
		)
		.replace(caseOpeningSignatureFooter, "");
	return caseOpeningBodies.some(template => matchesSupportEmail(acknowledgment, template));
}

const replyTimestamp = new Intl.DateTimeFormat("en-US", {
	day: "2-digit",
	month: "short",
	year: "numeric",
	hour: "2-digit",
	minute: "2-digit",
	second: "2-digit",
	hourCycle: "h23",
});

export function supportReplyTimestamp(value?: string): string | undefined {
	if (!supportUtcTimestamp(value)) return value;
	const parts = Object.fromEntries(
		replyTimestamp.formatToParts(new Date(value)).map(({ type, value }) => [type, value]),
	);
	return `${parts.day} ${parts.month} ${parts.year} ${parts.hour}:${parts.minute}:${parts.second}`;
}

function commentLines(comment: SupportComment, caseAuthor?: string, replyText?: SupportReplyText): string[] {
	return [
		[
			supportReplyTimestamp(comment.createdAt) ?? "Time unavailable",
			comment.author ?? "Author unavailable",
			comment.f5Author ? "F5 email domain, Support role unverified" : "Support role unverified",
			...(comment.id ? [`Comment ID: ${comment.id}`] : []),
			`${comment.attachments} attachment(s)`,
		].join(" · "),
		...supportReplyBody(replyText?.get(comment) ?? comment.text ?? "Comment text unavailable.", caseAuthor).split(
			"\n",
		),
		"",
	];
}

export function supportReplyLines(thread: SupportThread, includeText = false, caseAuthor?: string): string[] {
	const comments = thread.comments.filter(comment => !isCaseOpeningAcknowledgment(comment));
	const latest = comments[0];
	const f5 = comments.find(comment => comment.f5Author);
	const summary = [
		"No loaded comment is verified as an F5 Support reply.",
		`Conversation coverage: ${thread.coverage}.`,
	];
	if (!latest)
		return [
			...summary,
			thread.comments.length ? "No replies to display." : "No comments are available in the loaded conversation.",
		];
	const reference = (label: string, comment: SupportComment) => {
		const time = supportUtcTimestamp(comment.createdAt) ? comment.createdAt : "Time unavailable";
		const excerpt = includeText
			? supportReplyBody(comment.text ?? "", caseAuthor)
					.trim()
					.slice(0, 1600)
			: undefined;
		return [
			`**${label}** · ${time}${comment.id ? ` · Comment ID: ${comment.id}` : ""}`,
			...(includeText && excerpt
				? ["", ...excerpt.split("\n").map(line => `> ${line.replace(/[\\`*_[\]<>!]/g, "\\$&")}`), ""]
				: []),
		];
	};
	const dated = comments.every(comment => supportUtcTimestamp(comment.createdAt));
	const newest = dated ? "Newest loaded" : "Loaded";
	return [
		...summary,
		...(!dated ? ["Some comments lack a verified timestamp, so their order is uncertain."] : []),
		"",
		...reference(
			f5 === latest
				? `${newest} F5-domain comment (Support role unverified)`
				: `${newest} comment (Support role unverified)`,
			latest,
		),
		...(f5 && f5 !== latest ? reference(`${newest} F5-domain comment (Support role unverified)`, f5) : []),
		...(includeText
			? [
					"",
					"**Recommended next step:** Verify the cited comment's author in the case conversation before treating it as Support guidance.",
				]
			: []),
	];
}

export function supportConversationLines(
	detail: SupportDetail,
	thread: SupportThread,
	replyText?: SupportReplyText,
): string[] {
	const original = fields({
		"Product Data": detail.productData?.replace(supportEmailReference, ""),
		"Timeline of Issue": detail.timeline?.replace(supportEmailReference, ""),
		"Issue is currently happening": detail.ongoing === undefined ? undefined : detail.ongoing ? "Yes" : "No",
		Timezone: detail.timezone,
		"Additional Details": detail.description?.replace(supportEmailReference, ""),
	});
	return [
		"Original request",
		...(original.length ? original.join("\n").split("\n") : ["Request text unavailable."]),
		"",
		...supportThreadLines(thread, detail.case.author, replyText),
	];
}

export function supportCommentsForDisplay(
	comments: readonly SupportComment[],
	replyText?: SupportReplyText,
): SupportComment[] {
	return comments
		.filter(comment => !isCaseOpeningAcknowledgment(comment, replyText?.get(comment)))
		.sort((left, right) => {
			if (!supportUtcTimestamp(left.createdAt)) return supportUtcTimestamp(right.createdAt) ? 1 : 0;
			return supportUtcTimestamp(right.createdAt) ? compareSupportTime(left.createdAt, right.createdAt) : -1;
		});
}

export function supportThreadLines(thread: SupportThread, caseAuthor?: string, replyText?: SupportReplyText): string[] {
	const comments = supportCommentsForDisplay(thread.comments, replyText);
	return [
		`Conversation · ${comments.length} comment(s) · ${thread.coverage}`,
		...(thread.problem ? [thread.problem] : []),
		"",
		...comments.flatMap(comment => commentLines(comment, caseAuthor, replyText)),
		...(thread.coverage === "complete" && !comments.length
			? [thread.comments.length ? "No replies to display." : "No replies yet."]
			: []),
	];
}

export function supportAnalysisLines(analysis?: SupportAnalysis, expanded = true): string[] {
	if (!analysis) return ["Analysis will start after the initial comment read."];
	const { report, status, stage, evidence, gaps, choices } = analysis;
	const cited = new Set<string>();
	const sections = report
		? ([
				["Summary", report.summary],
				["Relevant configuration and changes", report.findings],
				["Recommended next steps", report.nextSteps],
			] as const)
		: [];
	return [
		stage,
		...(choices?.map(choice => supportTargetLabel(choice)) ?? []),
		...sections.flatMap(([heading, entries]) => [
			"",
			heading,
			...(!entries.length
				? ["No supported findings."]
				: entries.map(statement => {
						for (const ref of statement.refs) cited.add(ref);
						return `• ${statement.basis}: ${statement.text} [${statement.refs.join(", ")}]`;
					})),
		]),
		...supportVerificationLines(analysis),
		...(gaps.length ? ["", ...gaps] : []),
		...(expanded && (status === "complete" || status === "unavailable")
			? [
					"",
					"Evidence",
					...evidence
						.filter(
							entry =>
								cited.has(entry.id) ||
								entry.source === "audit" ||
								entry.source === "configuration" ||
								entry.source === "health",
						)
						.flatMap(entry => [
							`[${entry.id}] ${entry.source} · ${entry.label}${entry.time ? ` · ${entry.time}` : ""}`,
							...(entry.source === "audit" || entry.source === "configuration" || entry.source === "health"
								? entry.text.split("\n")
								: []),
						]),
				]
			: []),
	];
}

export function latestSupportCaseDate({ createdAt, updatedAt }: SupportCase): string | undefined {
	const created = supportUtcTimestamp(createdAt) ? createdAt : undefined;
	if (!supportUtcTimestamp(updatedAt)) return created;
	return !created || compareSupportTime(updatedAt, created) >= 0 ? updatedAt : created;
}

const caseDateFormat = new Intl.DateTimeFormat("en-US", {
	month: "short",
	day: "numeric",
	hour: "numeric",
	minute: "2-digit",
	hourCycle: "h12",
});

function supportCaseDateLabel(item: SupportCase): string {
	const date = latestSupportCaseDate(item);
	if (!date) return "—";
	const { month, day, hour, minute, dayPeriod } = Object.fromEntries(
		caseDateFormat.formatToParts(new Date(date)).map(({ type, value }) => [type, value]),
	);
	return `${month} ${day} ${hour}:${minute}${dayPeriod}`;
}

const listColumns = [
	["caseId", "ID", 9, 0],
	["subject", "Subject", 0, 0],
	["updatedAt", "Updated", 14, 36],
	["author", "Author", 8, 88],
	["priority", "Priority", 10, 88],
	["status", "Status", 6, 49],
] as const;

export function visibleSupportListColumns(filter: SupportFilter, width: number) {
	return listColumns.filter(
		([key, , , minimumWidth]) => width >= minimumWidth && (key !== "status" || filter === "all"),
	);
}

export function supportListCell(item: SupportCase, key: (typeof listColumns)[number][0]): string {
	if (key === "updatedAt") return supportCaseDateLabel(item);
	const value = item[key]?.replaceAll("\n", " ").trim();
	if (value && key === "priority") return supportCasePriorityLabel(value);
	return value ?? "—";
}

export function supportListSummary(result: Extract<SupportResult, { action: "list" }>): string {
	const count = result.cases.length;
	const ticket = result.filter === "active" ? "open ticket" : result.filter === "closed" ? "closed ticket" : "ticket";
	const summary = count ? `${count} ${ticket}${count === 1 ? "" : "s"}` : `No ${ticket}s`;
	const query = result.search ? ` matching “${result.search}”` : "";
	const coverage = !count && result.partial ? " in the loaded results" : "";
	return `${summary}${query}${coverage} · ${result.scope === "admin" ? "Tenant-wide" : "My Tickets"}`;
}

export function formatSupportResult(result: SupportResult, replyText?: SupportReplyText): string {
	if (result.action === "list") {
		return [
			supportListSummary(result),
			...(result.partial ? ["Partial results in the selected scope."] : []),
			...result.cases.map(item =>
				[
					`Case ${item.caseId ?? "ID unavailable"}`,
					item.subject?.replaceAll("\n", " ") ?? "Subject unavailable",
					item.workspace ?? "Workspace unavailable",
					item.namespace ?? "Namespace unavailable",
					item.type ?? "Type unavailable",
					item.createdAt ?? "Creation time unavailable",
					item.author ?? "Author unavailable",
					item.status ?? "Status unavailable",
					item.updatedAt ?? "Update time unavailable",
					item.objectName ? `XC object ${item.objectName}` : undefined,
				]
					.filter(Boolean)
					.join(" · "),
			),
		].join("\n");
	}
	if (result.action === "get") {
		return [`${result.tenant} · Support case`, ...supportCaseLines(result)].join("\n");
	}
	if (result.action === "comments") {
		const comments = supportCommentsForDisplay(result.comments, replyText);
		return [
			`${result.tenant} · Comments for XC object ${result.objectName}`,
			`Created until ${result.until} · ${comments.length} shown`,
			...(result.partial ? ["XC returned partial comments or did not confirm completeness."] : []),
			...(result.oldest ? [`Oldest returned timestamp: ${result.oldest}`] : []),
			"",
			...comments.flatMap(comment => commentLines(comment, undefined, replyText)),
		].join("\n");
	}
	const { draft } = result;
	return [
		`${result.tenant} · Support draft preview`,
		...fields({
			Workspace: draft.workspace,
			Namespace: draft.namespace,
			Type: draft.type,
			Topic: draft.topic,
			Priority: draft.priority,
			Subject: draft.subject,
			"Product Data": draft.productData,
			"Timeline of Issue": draft.timeline,
			"Issue is currently happening": draft.ongoing ? "Yes" : "No",
			Timezone: draft.timezone,
			"Additional Details": draft.additionalDetails,
		}),
		...(result.namespaceEligibility === "unverified"
			? ["Namespace eligibility is unverified for the active context."]
			: []),
	].join("\n");
}
