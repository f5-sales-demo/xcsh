import type { PluginView } from "@f5-sales-demo/pi-agent-core";

function credentialField(key: string): boolean {
	return /^(?:access|refresh|auth|api|bearer|session|csrf|oauth|id)?token$|password|passphrase|authorization|privatekey|apikey|clientsecret|secretaccesskey|^bootstraprefs?$|^(?:set)?cookie$|^credentials?$|^secret$/i.test(
		key.replace(/[^a-z0-9]/gi, ""),
	);
}

function safeText(text: string): string {
	return text
		.replace(/(?:\u001b\[|\u009b)[0-?]*[ -/]*[@-~]/g, "")
		.replace(/(?:\u001b[\]PX^_]|[\u0090\u0098\u009d-\u009f])[\s\S]*?(?:\u0007|\u001b\\|\u009c|$)/g, "")
		.replace(/[\p{Cc}\p{Cf}]/gu, char =>
			char === "\n" || char === "\t" || char === "\u200c" || char === "\u200d" ? char : char === "\r" ? "" : " ",
		)
		.replace(
			/-----BEGIN [^\r\n]*PRIVATE KEY-----[\s\S]*?(?:-----END [^\r\n]*PRIVATE KEY-----|$)/gi,
			"[Private key redacted]",
		)
		.replace(/\b(?:Bearer|APIToken|Basic) +[A-Za-z0-9+/_~=.-]+/gi, "[Credential redacted]")
		.replace(/https?:\/\/[^\s/@]+:[^\s/@]+@[^\s"'<>]+/gi, "[Credential URL redacted]")
		.replace(/\beyJ[\w-]+\.[\w-]+\.[\w-]+\b/g, "[Token redacted]")
		.replace(/--([\w-]+)([ \t]+)("(?:[^"\\]|\\.)*"|'[^']*'|[^\s,;}]+)/g, (match, key: string, separator: string) =>
			credentialField(key) ? `--${key}${separator}[Redacted]` : match,
		)
		.replace(
			/(?<![\w-])([\w-]+)(["']?\s*[:=]\s*)("(?:[^"\\]|\\.)*"|'[^']*'|[^\s,;}]+)/g,
			(match, key: string, separator: string) => (credentialField(key) ? `${key}${separator}[Redacted]` : match),
		);
}

/** Display-only redaction. Keep model-visible and journal evidence untouched. */
export function safeToolValue(value: unknown, seen = new Set<object>()): unknown {
	if (typeof value === "string") return safeToolText(value);
	if (value === null || typeof value !== "object") return value;
	if (seen.has(value)) return "[Circular reference]";
	if (value instanceof Date) return value;
	seen.add(value);
	const safe = Array.isArray(value)
		? value.map(item => safeToolValue(item, seen))
		: Object.fromEntries(
				Object.entries(value).map(([key, child]) => [
					safeText(key),
					credentialField(key) ? "[Redacted]" : safeToolValue(child, seen),
				]),
			);
	seen.delete(value);
	return safe;
}

export function safeToolText(text: string): string {
	if (/^\s*[{[]/.test(text)) {
		try {
			const value = JSON.parse(text);
			const safe = safeToolValue(value);
			if (JSON.stringify(safe) !== JSON.stringify(value)) return JSON.stringify(safe, null, 2);
			return text;
		} catch {
			// Preserve non-JSON output as text.
		}
	}
	return safeText(text);
}

export function safeToolView(view: PluginView): PluginView {
	const safe = safeToolValue(view) as PluginView;
	return {
		...safe,
		sections: safe.sections?.map(section => {
			if (section.kind !== "code" || !section.argv) return section;
			return {
				...section,
				argv: section.argv.map((arg, index, argv) => {
					const preceding = argv[index - 1];
					return preceding?.startsWith("--") && !preceding.includes("=") && credentialField(preceding)
						? "[Redacted]"
						: arg;
				}),
			};
		}),
	};
}
