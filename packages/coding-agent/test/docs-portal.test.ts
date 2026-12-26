import { describe, expect, test } from "bun:test";
import { DocsPortal, PORTAL_ROOT } from "../src/services/docs-portal";

const site = new URL(PORTAL_ROOT).origin;
const project = `${site}/canada/llms.txt`;
const contents = `${site}/canada/_llms-txt/en.txt`;
const section = `${site}/canada/_llms-txt/en/use-case.txt`;
const page = `${site}/canada/en/use-case/`;
const small = `${site}/canada/llms-small.txt`;
const full = `${site}/canada/llms-full.txt`;
const paragraph =
	"Origin placement selects where the application runs. Advertisement selects the Canadian Regional Edge. A service policy authorizes each client by source country.";

function fixture() {
	const entries = new Map<string, Response>([
		[
			PORTAL_ROOT,
			new Response(
				"# Portal\n\n## Demo projects\n\n- [Canada topology](/canada/llms.txt): Canadian origins and access",
				{ headers: { etag: '"one"' } },
			),
		],
		[
			project,
			new Response(
				"# Canada\n\n## Documentation Sets\n- [Abridged](/canada/llms-small.txt)\n- [Complete](/canada/llms-full.txt)\n\n## Sections\n- [Canada overview](/canada/_llms-txt/en.txt)",
			),
		],
		[
			contents,
			new Response(
				"# Canada overview\n\n## Contents\n- [Canadian traffic path](/canada/_llms-txt/en/use-case.txt): Origin placement, Regional Edge advertisement and source country authorization\n- [Bad](/other/a.txt)",
			),
		],
		[section, new Response(`# Canadian traffic path\n\n${paragraph}`)],
		[
			page,
			new Response(`<link rel="canonical" href="${page}"><main><p>${paragraph}</p></main>`, {
				headers: { "content-type": "text/html" },
			}),
		],
	]);
	const requests: Array<{ url: string; headers: Headers }> = [];
	let now = 0;
	const portal = new DocsPortal({
		now: () => now,
		fetch: async (url, options) => {
			requests.push({ url: String(url), headers: new Headers(options?.headers) });
			return entries.get(String(url))?.clone() ?? new Response(null, { status: 404 });
		},
	});
	return {
		portal,
		entries,
		requests,
		advance: () => {
			now += 24 * 60 * 60_000;
		},
	};
}

const query =
	"For the Canada topology, explain origin placement, Regional Edge advertisement and source country authorization";

describe("progressive portal documentation", () => {
	test("reads the directory by itself, then stops at focused evidence and verifies its public citation", async () => {
		const { portal, requests } = fixture();
		expect((await portal.retrieve({})).projects?.map(entry => entry.title)).toEqual(["Canada topology"]);
		expect(requests.map(request => request.url)).toEqual([PORTAL_ROOT]);
		const result = await portal.retrieve({ query });
		expect(result.passages.some(passage => passage.citation === page && passage.text === paragraph)).toBe(true);
		expect(result.gaps).toEqual([]);
		expect(requests.map(request => request.url)).toEqual([PORTAL_ROOT, project, contents, section, page]);
	});

	test("revalidates by validator and retains stale discovery on outage", async () => {
		const { portal, entries, requests, advance } = fixture();
		await portal.retrieve({});
		advance();
		entries.set(PORTAL_ROOT, new Response(null, { status: 304 }));
		expect((await portal.retrieve({})).status).toBe("validated");
		expect(requests.at(-1)?.headers.get("if-none-match")).toBe('"one"');
		advance();
		entries.set(PORTAL_ROOT, new Response("# Malformed"));
		const result = await portal.retrieve({});
		expect(result.status).toBe("cached");
		expect(result.projects).toHaveLength(1);
	});

	test("blocks redirects and cycles, skips oversized aggregates, and reports missing evidence", async () => {
		const { portal, entries, requests } = fixture();
		entries.set(
			contents,
			new Response(
				"# Contents\n\n## Contents\n- [Cycle](/canada/llms.txt): Canada\n- [Escape](/other/a.txt): Canada\n- [Canadian traffic path](/canada/_llms-txt/en/use-case.txt): traffic path",
			),
		);
		entries.set(section, new Response(null, { status: 302, headers: { location: `${site}/other/a.txt` } }));
		entries.set(small, new Response(null, { headers: { "content-length": "61000000" } }));
		const result = await portal.retrieve({ query });
		expect(requests.map(request => request.url)).toEqual([PORTAL_ROOT, project, contents, section, small, full]);
		expect(result.passages).toEqual([]);
		expect(result.gaps.join(" ")).toMatch(/redirect|limit|unavailable/i);
	});

	test("honors disabled fetch, cancellation and English fallback", async () => {
		const { portal, requests } = fixture();
		expect((await portal.retrieve({ fetchEnabled: false })).status).toBe("disabled");
		expect(requests).toHaveLength(0);
		await expect(portal.retrieve({ signal: AbortSignal.abort() })).rejects.toThrow();
		expect(requests).toHaveLength(0);
		expect((await portal.retrieve({ query, locale: "fr" })).gaps.join(" ")).toContain("English");
	});
});

test("walks deep mixed-format indexes and stops before the editions", async () => {
	const { portal, entries, requests } = fixture();
	const indices = [
		"/canada/_llms-txt/network/llms.txt",
		"/canada/_llms-txt/network/design/llms.txt",
		"/canada/_llms-txt/network/design/placement/llms.txt",
		"/canada/_llms-txt/network/design/placement/traffic/llms.txt",
	];
	entries.set(
		project,
		new Response(
			`# Canada\n\n- [Origin placement](${indices[0]})\n\n## Documentation Sets\n- [Complete](/canada/llms-full.txt)`,
		),
	);
	for (let i = 0; i < indices.length; i++) {
		entries.set(
			site + indices[i],
			new Response(
				"# Directory\n\n" +
					(i % 2 ? "## Sources\n\n" : "") +
					"- [Canadian traffic path](" +
					(indices[i + 1] ?? section) +
					"): Origin placement and client source country",
			),
		);
	}
	const result = await portal.retrieve({ query });
	expect(requests.map(request => request.url)).toEqual([
		PORTAL_ROOT,
		project,
		...indices.map(path => site + path),
		section,
		page,
	]);
	expect(result.passages[0]?.citation).toBe(page);
	expect(result.gaps).toEqual([]);
});

test("uses an advertised locale's focused content before considering English", async () => {
	const { portal, entries, requests } = fixture();
	const frenchIndex = `${site}/canada/fr/llms.txt`;
	const frenchSection = `${site}/canada/_llms-txt/fr/use-case.txt`;
	entries.set(
		project,
		new Response(
			"# Canada\n\n## Sections\n- [English](/canada/_llms-txt/en.txt)\n\n## Translations\n- [Français](/canada/fr/llms.txt)",
		),
	);
	entries.set(
		frenchIndex,
		new Response(
			"# Canada\n\n## Sections\n- [Origine et présence](/canada/_llms-txt/fr/use-case.txt): Origine et présence",
		),
	);
	const french =
		"Les points de présence au Canada sont distincts. Chaque client rejoint le service selon son origine et les règles du site.";
	entries.set(frenchSection, new Response(`# Origine et présence\n\n${french}`));
	const result = await portal.retrieve({ query: "Canada, origine, présence, service", locale: "fr" });
	expect(result.passages[0]?.text).toBe(french);
	expect(result.gaps).toEqual([]);
	expect(requests.map(request => request.url)).not.toContain(contents);
});

test("reads provider content leaves with leading Markdown comments", async () => {
	const { portal, entries } = fixture();
	const canonicalLeaf = `${site}/canada/en/use-case/_llms/content/content.txt`;
	entries.set(
		contents,
		new Response(
			"# Contents\n\n- [Canadian traffic path](/canada/en/use-case/_llms/content/content.txt): origin placement and source authorization",
		),
	);
	entries.set(canonicalLeaf, new Response(`<!-- Publication metadata -->\n\n# Canadian traffic path\n\n${paragraph}`));
	const result = await portal.retrieve({ query });
	expect(result.passages[0]).toMatchObject({ readUri: canonicalLeaf, citation: page, text: paragraph });
	expect(result.gaps).toEqual([]);
});

test("selects the Canada project and explanatory page for traffic and access paraphrases", async () => {
	const { portal, entries, requests } = fixture();
	entries.set(
		PORTAL_ROOT,
		new Response(
			"# Portal\n\n## Demo projects\n\n- [Origin server](/origin-server/llms.txt): Origin placement and routes\n" +
				"- [Canada topology](/canada/llms.txt): Canadian origins and access",
		),
	);
	entries.set(
		contents,
		new Response(
			"# Canada overview\n\n## Contents\n" +
				"- [Verification overview](/canada/_llms-txt/en/verify.txt): Check origin placement, source authorization and client access\n" +
				"- [Canadian traffic path](/canada/_llms-txt/en/use-case.txt): Canadian origin placement, Regional Edge advertisement and source authorization",
		),
	);
	const result = await portal.retrieve({
		query: "How does the Canada topology separate origin placement and client access?",
	});
	expect(result.passages[0]?.citation).toBe(page);
	expect(requests.some(request => request.url.includes("/verify.txt"))).toBe(false);
	const paraphrase = await portal.retrieve({ query: "Explain the Canadian traffic path." });
	expect(paraphrase.passages[0]?.citation).toBe(page);
});

test("prioritizes source-country decisions over the configuration map", async () => {
	const { portal, entries } = fixture();
	const map = `${site}/canada/_llms-txt/en/architecture.txt`;
	const policy =
		"The service policy classifies the actual source address. It authorizes only COUNTRY_CA and applies default deny to outside or unknown sources.";
	entries.set(
		contents,
		new Response(
			"# Canada overview\n\n## Contents\n" +
				"- [Configuration map](/canada/_llms-txt/en/architecture.txt): Locate the country-policy controls in the API source.\n" +
				"- [Canadian traffic path](/canada/_llms-txt/en/use-case.txt): Follow actual-source authorization and origin discovery.",
		),
	);
	entries.set(map, new Response("# Configuration map\n\nThe source-country policy belongs to the public listener."));
	entries.set(section, new Response(`# Canadian traffic path\n\n${policy}`));
	entries.set(
		page,
		new Response(`<link rel="canonical" href="${page}"><main><p>${policy}</p></main>`, {
			headers: { "content-type": "text/html" },
		}),
	);
	const result = await portal.retrieve({
		query: "Canada topology source country policy for a denied request at the public listener and the country matcher",
	});
	expect(result.passages[0]).toMatchObject({ citation: page, text: policy });
});
