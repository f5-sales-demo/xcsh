export type SurveyRead<Query> = {
	sequence: number;
	navigation: number;
	action: string;
	query?: Query;
	cancelledAfter?: number;
	inspected?: true;
};

export function confirmedReadCancellations<Query>(
	reads: Iterable<SurveyRead<Query>>,
	matchesQuery: (cancelled: Query, replacement: Query) => boolean,
): Set<number> {
	const evidence = [...reads];
	const confirmed = new Set<number>();
	const usedReplacements = new Set<number>();
	for (const read of evidence) {
		const { query, cancelledAfter } = read;
		if (query === undefined || cancelledAfter === undefined || read.inspected) continue;
		const replacement = evidence.find(
			candidate =>
				candidate.sequence > cancelledAfter &&
				candidate.navigation === read.navigation &&
				candidate.action === read.action &&
				candidate.inspected &&
				candidate.query !== undefined &&
				matchesQuery(query, candidate.query) &&
				!usedReplacements.has(candidate.sequence),
		);
		if (!replacement) continue;
		usedReplacements.add(replacement.sequence);
		confirmed.add(read.sequence);
	}
	return confirmed;
}
