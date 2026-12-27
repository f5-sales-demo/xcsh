import { parseInternalUrl } from "./parse";
import type { InternalUrl } from "./types";

/** Resolve historical benchmark inputs through the current offline routes. */
export function parseMeasurementDocsUrl(input: string): InternalUrl {
	return parseInternalUrl(
		input
			.replace(/^xcsh:\/\/documentation(?=[/?#]|$)/, "xcsh://docs/f5")
			.replace(/^xcsh:\/\/terraform-documentation(?=[/?#]|$)/, "xcsh://docs/terraform"),
	);
}

export function isOfflineMeasurementDocsUrl(url: InternalUrl, source: "f5" | "terraform"): boolean {
	if (url.protocol !== "xcsh:" || url.rawHost !== "docs" || url.username || url.password) return false;
	const prefix = `/${source}`;
	const pathname = url.rawPathname ?? url.pathname;
	if (pathname !== prefix && !pathname.startsWith(`${prefix}/`)) return false;
	return source !== "terraform" || !/^\/terraform\/release(?:\/|$)/.test(pathname);
}
