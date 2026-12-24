import type { SupportComment, SupportDetail, SupportResult, SupportThread } from "./xcsh-support";
import type { SupportAnalysis } from "./xcsh-support-analysis";

function fields(entries: Record<string, string | undefined>, showMissing = false): string[] {
	return Object.entries(entries).flatMap(([label, value]) =>
		value || showMissing ? [`${label}: ${value ?? "Unavailable"}`] : [],
	);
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
			Priority: item.priority,
			Created: item.createdAt,
			Author: item.author,
			Status: item.status,
			Updated: item.updatedAt,
		},
		true,
	);
}

function commentLines(comment: SupportComment): string[] {
	return [
		[
			comment.createdAt ?? "Time unavailable",
			comment.author ?? "Author unavailable",
			`${comment.attachments} attachment(s)`,
		].join(" · "),
		...(comment.text ?? "Comment text unavailable.").split("\n"),
		"",
	];
}

export function supportConversationLines(detail: SupportDetail, thread: SupportThread): string[] {
	const original = fields({
		"Product Data": detail.productData,
		"Timeline of Issue": detail.timeline,
		"Issue is currently happening": detail.ongoing === undefined ? undefined : detail.ongoing ? "Yes" : "No",
		Timezone: detail.timezone,
		"Additional Details": detail.description,
	});
	return [
		"Original request",
		...(original.length ? original.join("\n").split("\n") : ["Request text unavailable."]),
		"",
		`Conversation · ${thread.comments.length} comment(s) · ${thread.coverage}`,
		...(thread.problem ? [thread.problem] : []),
		"",
		...thread.comments.flatMap(commentLines),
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
		...(choices?.map(choice => `${choice.kind} ${choice.name}`) ?? []),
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
		...(gaps.length ? ["", ...gaps] : []),
		...(expanded && (status === "complete" || status === "unavailable")
			? [
					"",
					"Evidence",
					...evidence
						.filter(entry => cited.has(entry.id) || entry.source === "audit" || entry.source === "configuration")
						.flatMap(entry => [
							`[${entry.id}] ${entry.source} · ${entry.label}${entry.time ? ` · ${entry.time}` : ""}`,
							...(entry.source === "audit" || entry.source === "configuration" ? entry.text.split("\n") : []),
						]),
				]
			: []),
	];
}

export function formatSupportResult(result: SupportResult): string {
	if (result.action === "list") {
		return [
			`${result.tenant} · ${result.scope} support requests · ${result.filter} · ${result.cases.length} returned`,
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
		return [
			`${result.tenant} · Comments for XC object ${result.objectName}`,
			`Created until ${result.until} · ${result.comments.length} returned`,
			...(result.partial ? ["XC returned partial comments or did not confirm completeness."] : []),
			...(result.oldest ? [`Oldest returned timestamp: ${result.oldest}`] : []),
			"",
			...result.comments.flatMap(commentLines),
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
