import { type ConsoleContext, resolveConsoleApiRead } from "../internal-urls/console-links";
import { displayApiText, safeApiText } from "../tools/xcsh-api-presentation";

export type InventoryValueRows = readonly (readonly [string, string | undefined])[];
export type InventoryDocumentText = (value: unknown) => string | undefined;

export function inventoryResourceDocument(secrets: readonly string[], console?: ConsoleContext, maximum = 180) {
	const consoleLinks = new Set<string>();
	const text: InventoryDocumentText = value => {
		if (typeof value !== "string" && typeof value !== "number") return;
		let label = String(value);
		for (const secret of secrets) if (secret) label = label.replaceAll(secret, "[Redacted]");
		return displayApiText(safeApiText(label), maximum).replace(/[\\`*_{}[\]()<>#!|~]/gu, "\\$&") || undefined;
	};
	return {
		text,
		consoleLinks,
		link(label: string, path: string, body: unknown, objectRouteId?: string, collectionFallback = false) {
			const url = resolveConsoleApiRead(console, path, body, objectRouteId);
			if (
				!url ||
				(url.type === "list" && !collectionFallback) ||
				secrets.some(secret => secret && url.url.includes(secret))
			)
				return text(label) ?? "";
			consoleLinks.add(url.url);
			return `[${text(label)}](<${url.url}>)`;
		},
	};
}

export function inventoryDocumentTable(
	headers: readonly string[] | undefined,
	rows: readonly (readonly (string | undefined)[])[],
): string {
	const labels = headers ?? rows[0]?.map(() => "");
	if (!labels?.length) return "";
	const row = (cells: readonly (string | undefined)[]) => `| ${cells.map(cell => cell || "—").join(" | ")} |`;
	return [`| ${labels.join(" | ")} |`, row(labels.map(() => "---")), ...rows.map(row)].join("\n");
}

export function inventoryValuesTable(fields: InventoryValueRows) {
	return inventoryDocumentTable(
		undefined,
		fields.filter(([, value]) => value),
	);
}

export const joinInventorySections = (parts: readonly string[]) => parts.filter(Boolean).join("\n\n");

export function nonDefaultInventoryValue<T extends string | number | boolean>(
	value: T,
	defaults: readonly T[] = [],
): T | "" {
	return defaults.includes(value) ? "" : value;
}
