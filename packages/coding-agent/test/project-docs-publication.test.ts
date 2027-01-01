import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DocsDocuments } from "../src/project-docs/documents";
import { buildDocs } from "../src/project-docs/runtime";
import { docsHomepage, snapshotDocs } from "../src/project-docs/source";

const project = process.env.XCSH_DOCS_TEST_PROJECT;
const enabled = !!project && !!process.env.XCSH_DOCS_RUNTIME;

test.skipIf(!enabled)(
	"publishes HTML and llms.txt for the pinned demo without changing terminal preview sources",
	async () => {
		const root = await mkdtemp(join(tmpdir(), "xcsh-docs-publication-test-"));
		const input = join(root, "input");
		const site = join(root, "site");
		const signal = AbortSignal.timeout(90_000);
		try {
			await snapshotDocs(join(project!, "docs"), input);
			const homepage = docsHomepage(input)!;
			await buildDocs({ root, input, homepage }, signal);
			const docs = new DocsDocuments(homepage, input, site);
			expect(docs.read(homepage)).toContain("[WAF]");
			expect(docs.read(homepage)).not.toContain("<CardGrid>");
			const english = await Bun.file(join(site, "en/index.html")).text();
			expect(/F5 Distributed Cloud sales demos/i.test(english)).toBe(true);
			expect(english).toContain("/fr/");
			expect(await Bun.file(join(site, "fr/index.html")).exists()).toBe(true);
			expect(await Bun.file(join(site, "images/hero-platform.svg")).text()).toContain("<svg");
			expect(docs.read("llms.txt")).toContain("](/llms-full.txt)");
			expect(docs.read("llms-full.txt")).toContain("F5 Distributed Cloud");
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	},
	95_000,
);
