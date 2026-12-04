import * as fs from "node:fs";
import { resolveReadPath } from "../../tools/path-utils";

export function imagePathsFromPaste(text: string, cwd: string): string[] {
	const isImage = (value: string): boolean => {
		if (!/\.(?:png|jpe?g|webp|gif|bmp|tiff?|svg)$/i.test(value)) return false;
		try {
			return fs.statSync(resolveReadPath(value, cwd), { throwIfNoEntry: false })?.isFile() ?? false;
		} catch {
			return false;
		}
	};
	let whole = text.trim();
	if ((whole.startsWith('"') && whole.endsWith('"')) || (whole.startsWith("'") && whole.endsWith("'")))
		whole = whole.slice(1, -1);
	// The path resolver accepts shell escapes; return the decoded filename.
	if (isImage(whole) && !whole.includes("\\")) return [whole];
	const parts: string[] = [];
	let token = "",
		quote = "";
	for (let index = 0; index < text.length; index++) {
		const char = text[index]!;
		const next = text[index + 1];
		if (char === "\\" && next && (next === quote || next === "\\" || (!quote && /[\s'"]/.test(next)))) {
			token += next;
			index++;
			continue;
		}
		if (quote) {
			if (char === quote) quote = "";
			else token += char;
		} else if (char === "'" || char === '"') quote = char;
		else if (/\s/.test(char)) {
			if (token) parts.push(token);
			token = "";
		} else token += char;
	}
	if (quote) return [];
	if (token) parts.push(token);
	return parts.length && parts.every(isImage) ? parts : [];
}
