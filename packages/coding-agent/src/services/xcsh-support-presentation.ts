import type { SupportResult } from "./xcsh-support";

function fields(entries: Record<string, string | undefined>): string[] {
	return Object.entries(entries).flatMap(([label, value]) => (value ? [`${label}: ${value}`] : []));
}

export function formatSupportResult(result: SupportResult): string {
	if (result.action === "list") {
		return [
			`${result.tenant} · ${result.scope} support requests · ${result.cases.length} returned`,
			...(result.partial ? ["Partial results in the selected scope."] : []),
			...result.cases.map(item =>
				[
					item.caseId ? `Case ${item.caseId}` : undefined,
					item.objectName ? `XC object ${item.objectName}` : undefined,
					item.subject,
					item.status,
					item.priority,
				]
					.filter(Boolean)
					.join(" · "),
			),
		].join("\n");
	}
	if (result.action === "get") {
		const { case: item } = result;
		return [
			`${result.tenant} · Support case`,
			...fields({
				"Provider case ID": item.caseId,
				"XC object name": item.objectName,
				Subject: item.subject,
				Status: item.status,
				Priority: item.priority,
				Type: item.type,
				Workspace: item.workspace,
				Namespace: item.namespace,
				Created: item.createdAt,
				Updated: item.updatedAt,
				"Product Data": result.productData,
				"Timeline of Issue": result.timeline,
				"Issue is currently happening": result.ongoing === undefined ? undefined : result.ongoing ? "Yes" : "No",
				Timezone: result.timezone,
				"Additional Details": result.description,
			}),
		].join("\n");
	}
	if (result.action === "comments") {
		return [
			`${result.tenant} · Comments for XC object ${result.objectName}`,
			`Created until ${result.until} · ${result.comments.length} returned`,
			...(result.partial ? ["XC returned partial comments or did not confirm completeness."] : []),
			...(result.oldest ? [`Oldest returned timestamp: ${result.oldest}`] : []),
			...result.comments
				.map(comment =>
					[
						[comment.createdAt, comment.author, comment.id].filter(Boolean).join(" · "),
						comment.text,
						comment.attachments ? `${comment.attachments} attachment(s)` : undefined,
					]
						.filter(Boolean)
						.join("\n"),
				)
				.map(comment => `\n${comment}`),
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
