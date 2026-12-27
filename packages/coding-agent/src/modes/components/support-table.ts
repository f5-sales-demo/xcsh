import { visibleWidth } from "@f5-sales-demo/pi-tui";
import {
	compareSupportTime,
	type SupportCase,
	type SupportFilter,
	supportPriorities,
} from "../../services/xcsh-support";
import {
	latestSupportCaseDate,
	supportCasePriorityLabel,
	supportListCell,
	visibleSupportListColumns,
} from "../../services/xcsh-support-presentation";
import { theme } from "../theme/theme";
import { selectorRow } from "./selector-frame";

function compareCaseDates(left: SupportCase, right: SupportCase): number {
	const a = latestSupportCaseDate(left);
	const b = latestSupportCaseDate(right);
	if (!a || !b) return Number(!a) - Number(!b);
	return compareSupportTime(a, b);
}

const authorOrder = new Intl.Collator(undefined, { sensitivity: "base" });
const priorityRanks = new Map(
	supportPriorities.map(({ value }, index) => [
		supportCasePriorityLabel(value).toLowerCase(),
		supportPriorities.length - index - 1,
	]),
);
const priorityRank = (value?: string) =>
	priorityRanks.get(supportCasePriorityLabel(value ?? "").toLowerCase()) ?? priorityRanks.size;

export const supportCaseComparators = {
	updatedAt: compareCaseDates,
	author: (left: SupportCase, right: SupportCase) => {
		const a = left.author?.trim();
		const b = right.author?.trim();
		if (!a || !b) return Number(!a) - Number(!b);
		return authorOrder.compare(a, b);
	},
	priority: (left: SupportCase, right: SupportCase) => priorityRank(left.priority) - priorityRank(right.priority),
};
export type SupportListSortField = keyof typeof supportCaseComparators;
export type SortHeaderCell = { field: SupportListSortField; start: number; end: number };

function isSortField(key: keyof SupportCase): key is SupportListSortField {
	return Object.hasOwn(supportCaseComparators, key);
}

export function supportTicketTable(
	items: readonly SupportCase[],
	filter: SupportFilter,
	inner: number,
	sort?: SupportListSortField,
) {
	const columns = visibleSupportListColumns(filter, inner);
	const widths = columns.map(([key, , length]) =>
		key === "status"
			? items.reduce<number>(
					(longest, item) => Math.max(longest, Math.min(11, visibleWidth(item.status ?? ""))),
					length,
				)
			: length,
	);
	widths[1] = Math.max(5, inner - widths.reduce((total, length) => total + length, 0) - columns.length * 2);
	const authorColumn = columns.findIndex(([key]) => key === "author");
	if (authorColumn >= 0) {
		const authorWidth = widths[authorColumn]!;
		const longestAuthor = items.reduce<number>(
			(longest, item) => Math.max(longest, visibleWidth(item.author?.trim() ?? "")),
			authorWidth,
		);
		const available = widths[1]! + authorWidth;
		const subjectMinimum = Math.min(24, Math.ceil(available / 3));
		widths[authorColumn] = Math.min(longestAuthor, available - subjectMinimum);
		widths[1] = available - widths[authorColumn]!;
	}
	const row = (item: SupportCase, selected = false) =>
		selectorRow(
			columns.map(([key]) => {
				const value = supportListCell(item, key);
				return key === "caseId" && item.caseId ? theme.underline(value) : value;
			}),
			widths,
			selected,
		);
	const sortableCells: SortHeaderCell[] = [];
	let column = 2;
	for (const [index, [key]] of columns.entries()) {
		const end = column + widths[index]!;
		if (isSortField(key)) sortableCells.push({ field: key, start: column, end });
		column = end + 2;
	}
	const header = selectorRow(
		columns.map(([key, label]) =>
			isSortField(key) ? theme.underline(label + (sort === key ? (key === "priority" ? " ↓" : " ↑") : "")) : label,
		),
		widths,
		false,
		"muted",
	);
	return { header, row, sortableCells };
}
