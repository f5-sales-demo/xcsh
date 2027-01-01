import { type CloudstatusFinding, includesCloudstatusWords } from "./anomalies";

type Span = { id: string; text: string };
type Update = { at: string; status: string; spans: Span[] };

const segmenter = new Intl.Segmenter("en", { granularity: "sentence" });
const spanLimit = 800;
const updateLimit = 3;
const noticeBudget = 4000;
const requestBudget = 16_000;
const maxSpans = 128;
const maxNoticeSpans = 32;
const displayBudget = 1000;
const selectionLimit = 6;
// Preserve customer actions while excluding passages that address the model's instruction hierarchy.
const assistantDirective =
	/\b(?:ignore|disregard|forget|override)\s+(?:(?:all|any|the|your|previous|prior|system|developer)\s+){0,5}(?:instructions?|polic(?:y|ies)|prompts?)\b/i;

function plainText(text: string): string {
	return text
		.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ")
		.replace(/\s+/g, " ")
		.trim();
}

function* updateSpans(body: string): Iterable<string> {
	const evidence = body
		.split(/\r?\n[ \t]*\r?\n/)
		.filter(paragraph => !assistantDirective.test(paragraph))
		.join("\n");
	for (const line of evidence.matchAll(/[^\r\n]+/g)) {
		const text = plainText(line[0]);
		if (!text) continue;
		if (text.length <= spanLimit) {
			yield text;
			continue;
		}
		for (const part of segmenter.segment(text)) {
			const sentence = part.segment.trim();
			if (sentence && sentence.length <= spanLimit) yield sentence;
		}
	}
}

export function collectNoticeDetails(findings: CloudstatusFinding[]): Map<string, Update[]> {
	const details = new Map<string, Update[]>();
	let remaining = requestBudget;
	let nextId = 1;
	for (const finding of findings) {
		const updates: Update[] = [];
		let budget = Math.min(remaining, noticeBudget);
		let spanBudget = Math.min(maxSpans - nextId + 1, maxNoticeSpans);
		const scope = finding.detailScope;
		for (const update of (finding.updates ?? []).slice(0, updateLimit)) {
			const spans: Span[] = [];
			for (const text of updateSpans(update.body)) {
				if (
					text.length > budget ||
					(scope?.exclude.some(name => includesCloudstatusWords(text, name)) &&
						!scope.include.some(name => includesCloudstatusWords(text, name)))
				)
					continue;
				spans.push({ id: `d${nextId++}`, text });
				budget -= text.length;
				remaining -= text.length;
				spanBudget -= 1;
				if (!budget || !spanBudget) break;
			}
			if (spans.length) {
				updates.push({
					at: plainText(update.at).slice(0, 40),
					status: plainText(update.status).slice(0, 40),
					spans,
				});
			}
			if (!budget || !spanBudget) break;
		}
		if (updates.length) details.set(finding.id, updates);
		if (!remaining || nextId > maxSpans) break;
	}
	return details;
}

/** Rank model input by question overlap and specificity. Keep the original evidence for rendering. */
export function rankNoticeDetails(updates: Update[] | undefined, question: string): Update[] | undefined {
	if (!updates) return;
	const terms = new Set(question.toLowerCase().match(/\b[\p{L}\d]{3,}\b/gu));
	const score = (text: string) => {
		const words = new Set(text.toLowerCase().match(/\b[\p{L}\d]{3,}\b/gu));
		const overlap = [...terms].filter(term => words.has(term)).length;
		const values = new Set(text.match(/\d+/g)).size;
		const action = /\b(?:before|after|by|must|need to|required|recommend|ensure|expect|may experience)\b/i.test(text);
		return Math.min(4, overlap) + Math.min(4, values) * 2 + Number(action) * 3;
	};
	return updates.map(update => ({
		...update,
		spans: update.spans
			.map(span => ({ span, score: score(span.text) }))
			.sort((left, right) => right.score - left.score)
			.map(({ span }) => span),
	}));
}

export function selectNoticeDetails(updates: Update[], ids: unknown): string[] | undefined {
	if (!Array.isArray(ids) || !ids.length || ids.length > selectionLimit || new Set(ids).size !== ids.length) return;
	const spans = updates.flatMap(update => update.spans).filter(span => ids.includes(span.id));
	if (spans.length !== ids.length) return;
	const text = spans.map(span => span.text);
	if (text.join(" ").length <= displayBudget) return text;
}
