import type { CanonicalTerraformIndex } from "./terraform-types";
import type { InternalResource, InternalUrl } from "./types";

export interface TerraformResolver {
	resolve(url: InternalUrl): Promise<InternalResource>;
}

function makeResource(url: InternalUrl, content: string): InternalResource {
	return {
		url: url.href,
		content,
		contentType: "text/markdown",
		size: Buffer.byteLength(content, "utf-8"),
		sourcePath: `xcsh://terraform${url.rawPathname ?? "/"}`,
	};
}

export function createTerraformResolver(index?: CanonicalTerraformIndex): TerraformResolver {
	return {
		async resolve(url: InternalUrl): Promise<InternalResource> {
			if (!index?.pages.length) return makeResource(url, "# Terraform documentation index unavailable.\n");
			const query = (url.rawPathname ?? url.pathname).replace(/^\/+|\/+$/g, "");
			const parts = query.split("/");
			const name = parts.at(-1) ?? "";
			const matches = index.pages.filter(page => !query || page.provider_name === name || page.category === name);
			const pages = query ? matches : matches.filter(page => page.role === "fundamentals");
			const rows = pages.map(page => `- [${page.title}: ${page.role}](${page.source_url}) — ${page.summary}`);
			return makeResource(
				url,
				[
					`# Terraform documentation (${index.providerTag ?? index.provider})`,
					"",
					`Provider source: ${index.providerCommit ?? "canonical corpus"}`,
					"",
					"Follow the indexed source links for exact configuration, required fields and validation constraints.",
					"",
					...(rows.length ? rows : ["No matching canonical documentation pages."]),
				].join("\n"),
			);
		},
	};
}
