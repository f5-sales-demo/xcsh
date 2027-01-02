import type { InternalUrl } from "./types";

export function isOfflineMeasurementDocsUrl(url: InternalUrl, source: "f5" | "terraform"): boolean {
	if (url.protocol !== "xcsh:" || url.rawHost !== "docs" || url.username || url.password) return false;
	const prefix = `/${source}`;
	const pathname = url.rawPathname ?? url.pathname;
	if (pathname !== prefix && !pathname.startsWith(`${prefix}/`)) return false;
	return source !== "terraform" || !/^\/terraform\/release(?:\/|$)/.test(pathname);
}
