import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { Script } from "node:vm";
import { parse } from "yaml";

const workflow = parse(readFileSync(new URL("../../../../.github/workflows/ci.yml", import.meta.url), "utf8"));
const source = workflow.jobs["image-runtime-paths"].steps[0].with.script;
const selector = new Script(`(async () => {\n${source}\n})()`);

interface PullFile {
	filename: string;
	status: string;
	previous_filename?: string;
}

const repository = { full_name: "f5-sales-demo/xcsh" };
const pull = {
	number: 1,
	state: "open",
	head: { repo: repository, sha: "a".repeat(40) },
	base: { repo: repository, ref: "main", sha: "b".repeat(40) },
	updated_at: "2026-12-17T20:00:00Z",
};

async function select(files: PullFile[], changedFiles = files.length, after: Partial<typeof pull> = {}) {
	const before = { ...pull, changed_files: changedFiles };
	let snapshots = 0;
	const outputs: Record<string, boolean> = {};
	await selector.runInNewContext({
		context: { repo: { owner: "f5-sales-demo", repo: "xcsh" }, payload: { pull_request: pull } },
		github: {
			rest: { pulls: { get: async () => ({ data: snapshots++ === 0 ? before : { ...before, ...after } }) } },
			paginate: async () => files,
		},
		core: {
			info: () => {},
			setOutput: (name: string, value: boolean) => {
				outputs[name] = value;
			},
		},
	});
	return outputs.docs_only;
}

describe("iMac image and worker path selection", () => {
	const markdown = { filename: "docs/en/guide.mdx", status: "modified" };
	const rename = { filename: "docs/en/guide.mdx", previous_filename: "docs/en/old.md", status: "renamed" };

	it("accepts Markdown, root READMEs, and documentation-to-documentation renames", async () => {
		expect(await select([markdown, { filename: "README.fr.md", status: "removed" }])).toBe(true);
		expect(await select([rename])).toBe(true);
	});

	it("keeps the checks for code paths, redirected renames, and unknown file records", async () => {
		expect(await select([markdown, { filename: "packages/utils/src/index.ts", status: "modified" }])).toBe(false);
		expect(await select([{ ...rename, previous_filename: "README.sh" }])).toBe(false);
		expect(await select([{ ...rename, filename: "scripts/guide.ts" }])).toBe(false);
		expect(await select([{ filename: markdown.filename, status: "renamed" }])).toBe(false);
		expect(await select([{ ...markdown, status: "unknown" }])).toBe(false);
	});

	it("leaves the skip unset for truncated, duplicated, or changing file listings", async () => {
		expect(await select([markdown], 2)).toBeUndefined();
		expect(await select([markdown], 3000)).toBeUndefined();
		expect(await select([markdown, markdown])).toBeUndefined();
		expect(await select([markdown], 1, { head: { ...pull.head, sha: "c".repeat(40) } })).toBeUndefined();
		expect(await select([markdown], 1, { updated_at: "2026-12-17T20:01:00Z" })).toBeUndefined();
	});
});
