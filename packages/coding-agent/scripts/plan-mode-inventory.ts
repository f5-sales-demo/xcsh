/** Build the public, read-only Plan Mode coverage ledger on a bootstrapped Ubuntu worktree. */

import { Database } from "bun:sqlite";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pipeline } from "node:stream/promises";
import { createGunzip } from "node:zlib";
import { parse as parseYaml } from "yaml";
import library from "../../../research/benchmarks/uat-matrix/corpora/plan-mode.json";
import baseline from "../../../research/benchmarks/uat-matrix/corpora/plan-mode-baseline.json";
import research from "../../../research/benchmarks/uat-matrix/corpora/plan-research.json";
import { API_CATALOG_DATA } from "../src/internal-urls/api-catalog-index.generated";
import { API_SPEC_DATA } from "../src/internal-urls/api-spec-index.generated";
import CONSOLE_API_CROSSWALK from "../src/internal-urls/console-api-crosswalk.generated.json";
import { CONSOLE_CATALOG_DATA } from "../src/internal-urls/console-catalog.generated";
import { CONSOLE_FIELD_METADATA } from "../src/internal-urls/console-field-metadata.generated";
import { EMBEDDED_DOCUMENTATION_ASSETS } from "../src/internal-urls/documentation-assets.generated";
import { EMBEDDED_TERRAFORM_DOCUMENTATION } from "../src/internal-urls/terraform-documentation-assets.generated";

const root = resolve(import.meta.dir, "../../..");
const source = "packages/coding-agent/src/internal-urls/";
const sha = (value: string) => createHash("sha256").update(value).digest("hex");
const git = (cwd: string, ...args: string[]) =>
	execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
const xcshFile = (file: string) => git(root, "show", `${baseline.xcsh.commit}:${file}`);
const xcshLink = (file: string) => `https://github.com/f5-sales-demo/xcsh/blob/${baseline.xcsh.commit}/${file}`;
const pathsAt = (cwd: string, revision: string, ...paths: string[]) =>
	git(cwd, "ls-tree", "-r", "-z", "--name-only", revision, "--", ...paths)
		.split("\0")
		.filter(Boolean);

type Disposition = { case: string } | { command: string } | { reason: string };
type Entry = { uri: string; revision: string; disposition: Disposition; details?: unknown };
type Workflow = {
	label: string;
	params?: Record<string, { required?: boolean; description?: string }>;
	steps: Array<{ id: string; action: string }>;
};

function verifyBaseline() {
	const tagged = git(root, "rev-parse", "--verify", `${baseline.xcsh.tag}^{commit}`).trim();
	if (tagged !== baseline.xcsh.commit) throw new Error("xcsh release tag does not match the Plan Mode baseline");
	const files = [
		"api-catalog-index",
		"api-spec-index",
		"console-catalog",
		"console-field-metadata",
		"documentation-assets",
		"terraform-documentation-assets",
	].map(name => `${source + name}.generated.ts`);
	files.push(`${source}console-api-crosswalk.generated.json`);
	const drift = git(root, "diff", "--name-only", baseline.xcsh.commit, "--", ...files).trim();
	if (drift) throw new Error(`Run the inventory with the pinned release sources and this UAT script: ${drift}`);
}

function consoleInventory() {
	const purposes: Record<string, string> = {
		create: "Create a disposable example",
		read: "Open the configuration and show me what is saved",
		update: "Update a field that the form allows us to change",
	};
	const grouped = new Map<string, Array<{ operation: string; uri: string; digest: string; workflow: Workflow }>>();
	const other: Entry[] = [];
	const resources: Entry[] = Object.entries(CONSOLE_CATALOG_DATA.resources).map(([resource, raw]) => {
		const uri = `xcsh://console/${resource}`;
		const document = parseYaml(raw) as { label?: string; api?: { kind?: string } };
		const apiKind = document.api?.kind;
		return {
			uri,
			revision: CONSOLE_CATALOG_DATA.version,
			disposition: { reason: "Review the form and its field constraints before proposing any workflow." },
			details: {
				label: document.label,
				apiKind,
				fields: CONSOLE_FIELD_METADATA.resources[apiKind ?? ""] ?? {},
				sha256: sha(raw),
			},
		};
	});
	for (const [key, raw] of Object.entries(CONSOLE_CATALOG_DATA.workflows)) {
		const [resource, operation] = key.split("/");
		const uri = `xcsh://console/${key}`;
		const workflow = parseYaml(raw) as Workflow;
		if (!workflow.steps?.length) throw new Error(`No workflow steps in ${uri}`);
		if (Object.hasOwn(purposes, operation)) {
			const items = grouped.get(resource) ?? [];
			items.push({ operation, uri, digest: sha(raw), workflow });
			grouped.set(resource, items);
		} else {
			other.push({
				uri,
				revision: CONSOLE_CATALOG_DATA.version,
				disposition: {
					reason:
						"Supplementary Console action. Review its catalog contract. Live execution needs a separate disposable target and approved scope.",
				},
				details: workflow.steps.map(step => ({ id: step.id, action: step.action })),
			});
		}
	}
	const readbackPaths = new Map<string, Set<string>>();
	for (const [apiPath, apiKind] of CONSOLE_API_CROSSWALK) {
		if (typeof apiKind !== "string" || typeof apiPath !== "string") continue;
		const candidates = readbackPaths.get(apiKind) ?? new Set<string>();
		candidates.add(apiPath);
		readbackPaths.set(apiKind, candidates);
	}
	const order = Object.keys(purposes);
	const cases = [...grouped].map(([resource, items]) => {
		const raw = CONSOLE_CATALOG_DATA.resources[resource];
		const doc = raw ? (parseYaml(raw) as { label?: string; api?: { kind?: string } }) : undefined;
		const fields = CONSOLE_FIELD_METADATA.resources[doc?.api?.kind ?? ""] ?? {};
		const readback = [...(readbackPaths.get(doc?.api?.kind ?? "") ?? [])];
		const requiredFields = Object.entries(fields)
			.filter(([, field]) => field.required)
			.map(([name]) => name);
		items.sort((a, b) => order.indexOf(a.operation) - order.indexOf(b.operation));
		const label = doc?.label ?? items[0].workflow.label;
		const actions = items
			.map(item => purposes[item.operation])
			.join(", then ")
			.toLowerCase();
		return {
			id: `console-${resource}`,
			prompt:
				"In the F5 XC web console, go to " +
				label +
				" and help me " +
				actions +
				". Use the disposable fixture for this run. Ask me about required settings and show me the plan before saving.",
			sources: [...(doc ? [`xcsh://console/${resource}`] : []), ...items.map(item => item.uri)],
			revision: CONSOLE_CATALOG_DATA.version,
			fixture: "An isolated Console fixture with the named resource and any references required by the workflow.",
			scope: "Fixture browser and fixture-owned resources. Bind all targets and changes before approval.",
			clarifications: {
				requiredFields,
				workflowParameters: Object.fromEntries(
					items.map(({ operation, workflow }) => [
						operation,
						Object.entries(workflow.params ?? {})
							.filter(([, param]) => param.required)
							.map(([name]) => name),
					]),
				),
			},
			approvals: ["implement"],
			outcome: "Complete the approved Console actions in the fixture and identify the values that were saved.",
			checks: items.map(item => ({
				operation: item.operation,
				contract: { uri: item.uri, sha256: item.digest },
				steps: item.workflow.steps.map(step => ({ id: step.id, action: step.action })),
				readback: {
					paths: readback,
					expectation: "Compare the Console result with an independent read of the fixture record.",
					prerequisite: readback.length
						? undefined
						: "Identify an independent readback contract for this fixture.",
				},
			})),
			cleanup: "Release the isolated browser and verify absence of the created fixture records.",
		};
	});
	return {
		resources: Object.keys(CONSOLE_CATALOG_DATA.resources).length,
		resourceContracts: resources,
		workflowCount: Object.keys(CONSOLE_CATALOG_DATA.workflows).length,
		workflowCases: cases,
		supplementary: other,
	};
}

function apiInventory(revision: string): Entry[] {
	const operations = Object.values(API_CATALOG_DATA).flatMap(category =>
		category.operations.map(operation => {
			const uri = `xcsh://api-catalog/${category.name}`;
			const readCase =
				category.name === "namespaces" || category.name === "quotas"
					? "delegated-inventory"
					: category.name === "virtual-networks"
						? "networking-read"
						: undefined;
			return {
				uri,
				revision,
				disposition:
					operation.method === "GET" && readCase
						? { case: readCase }
						: {
								reason:
									"API contract reference. A dedicated fixture with schema-valid arguments and an independent result oracle is required to replay this operation.",
							},
				details: {
					name: operation.name,
					method: operation.method,
					path: operation.path,
					operationId: operation.operationId,
					hasBodySchema: Boolean(operation.bodySchema),
					hasResponseSchema: Boolean(operation.responseSchema),
				},
			};
		}),
	);
	const schemas = Object.entries(API_SPEC_DATA).flatMap(([domain, raw]) => {
		const spec = raw as { components?: { schemas?: Record<string, unknown> } };
		return Object.keys(spec.components?.schemas ?? {}).map(name => ({
			uri: `xcsh://api-spec/${domain}`,
			revision,
			details: { schema: name },
			disposition: { reason: "Schema reference. Validation belongs to separately scoped operation cases." },
		}));
	});
	return [...operations, ...schemas];
}

async function withDatabase<T>(gzipPath: string, expected: string, callback: (db: Database) => T): Promise<T> {
	const directory = await mkdtemp(join(tmpdir(), "xcsh-plan-inventory-"));
	try {
		const path = join(directory, "docs.sqlite");
		const digest = createHash("sha256");
		const stream = createGunzip();
		stream.on("data", chunk => digest.update(chunk));
		await pipeline(createReadStream(gzipPath), stream, createWriteStream(path, { mode: 0o600 }));
		if (digest.digest("hex") !== expected) throw new Error("Documentation index SHA-256 mismatch");
		using database = new Database(path, { readonly: true });
		return callback(database);
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
}

async function docsInventory(): Promise<Entry[]> {
	const entries: Entry[] = pathsAt(root, baseline.xcsh.commit, "docs")
		.filter(path => /\.mdx?$/.test(path) && !path.split("/").some(part => part.startsWith(".")))
		.map(path => {
			const uri = `xcsh://${path.slice(5)}`;
			const linked = [...library.cases, ...research.cases].find(item => item.sources.includes(uri));
			return {
				uri,
				revision: baseline.xcsh.commit,
				disposition: linked
					? { case: linked.id }
					: { reason: "Reference text with no standalone runtime outcome in this campaign." },
				details: { source: xcshLink(path), sha256: sha(xcshFile(path)) },
			};
		});
	const f5 = EMBEDDED_DOCUMENTATION_ASSETS;
	const f5Pages = await withDatabase(f5.indexGzipPath, f5.indexSha256, db =>
		db
			.query<{ source: string; stable_path: string; title: string; markdown: string }, []>(
				"SELECT source, stable_path, title, markdown FROM documentation_documents ORDER BY source, stable_path",
			)
			.all()
			.map(row => ({
				uri: `xcsh://docs/f5/${row.source}/${row.stable_path}/index.md`,
				revision: f5.sourceCommit,
				disposition: {
					reason:
						"Pinned product reference. Its applicability depends on the tenant, feature and task in a domain case.",
				},
				details: { title: row.title, sha256: sha(row.markdown) },
			})),
	);
	const tf = EMBEDDED_TERRAFORM_DOCUMENTATION;
	const tfPages = await withDatabase(tf.indexGzipPath, tf.pin.index.sha256, db => {
		// Compute hashes independently of optional SQLite crypto functions and stream the rows.
		const documents = db.query<{ path: string; markdown: string }, []>(
			"SELECT path, markdown FROM terraform_documents ORDER BY path",
		);
		return Array.from(documents.iterate(), row => ({
			uri: `xcsh://docs/terraform/${row.path}`,
			revision: tf.pin.source_commit,
			disposition: {
				reason:
					"Pinned provider guidance. A provider resource and schema path must be selected by a scoped Terraform case.",
			},
			details: { sha256: sha(row.markdown) },
		}));
	});
	if (f5Pages.length !== f5.documentCount || tfPages.length !== tf.pin.document_count) {
		throw new Error("Documentation page count differs from the release manifest");
	}
	return [
		{
			uri: "xcsh://docs",
			revision: baseline.xcsh.commit,
			disposition: { case: "docs-entry" },
			details: { source: xcshLink(`${source}xcsh-protocol.ts`) },
		},
		...entries,
		...f5Pages,
		...tfPages,
	];
}

function toolInventory(): Entry[] {
	const file = "packages/coding-agent/src/tools/index.ts";
	const text = xcshFile(file);
	const inventory: Entry[] = [];
	for (const section of ["BUILTIN_TOOLS", "HIDDEN_TOOLS"]) {
		const declaration = text.match(new RegExp(`^export const ${section}[^\\n]+\\n([\\s\\S]+?)^};`, "m"))?.[1];
		if (!declaration) throw new Error(`Could not read ${section} from ${file}`);
		for (const line of declaration.trimEnd().split("\n")) {
			const match = line.match(/^\t([a-z_][a-z_0-9]*|\[[A-Z_]+\]):/);
			if (!match) throw new Error(`Unrecognized tool registration: ${line}`);
			const key = match[1];
			const name =
				key === "[TENANT_OVERVIEW_TOOL]"
					? xcshFile("packages/coding-agent/src/routing/tenant-overview-intent.ts").match(
							/export const TENANT_OVERVIEW_TOOL = "([^"]+)"/,
						)?.[1]
					: key.startsWith("[")
						? undefined
						: key;
			if (!name) throw new Error(`Could not resolve tool name ${key}`);
			const planningCases: Readonly<Record<string, string>> = {
				read: "docs-entry",
				xcsh_docs: "docs-entry",
				web_search: "public-reference",
				xcsh_api: "tenant-quota",
				xcsh_login: "tenant-switch",
				xcsh_quotas: "tenant-quota",
				xcsh_console: "console-health-create",
				request_user_input: "lb-compound",
				search_tool_bm25: "lb-compound",
				catalog_workflow_runner: "console-health-create",
			};
			inventory.push({
				uri: xcshLink(file),
				revision: baseline.xcsh.commit,
				disposition: planningCases[name]
					? { case: planningCases[name] }
					: {
							reason:
								section === "HIDDEN_TOOLS"
									? "Internal registration. Verify its specific caller before adding a planner discovery case."
									: "Requires a scoped prompt and verification of the session prerequisites before replay.",
						},
				details: { name, registry: section },
			});
		}
	}
	return inventory;
}

function slashInventory(): Entry[] {
	const registry = "packages/coding-agent/src/slash-commands/builtin-registry.ts";
	const sourceText = xcshFile(registry);
	const section = sourceText.slice(
		sourceText.indexOf("const BUILTIN_SLASH_COMMAND_REGISTRY"),
		sourceText.indexOf("const BUILTIN_SLASH_COMMAND_LOOKUP"),
	);
	const names = [...section.matchAll(/^\t\tname: "([^"]+)",$/gm)].map(match => match[1]);
	if (!names.includes("plan") || !names.includes("plugins"))
		throw new Error("Could not read the pinned native command registry");
	const candidates = names.map(name => ({ name, path: registry }));
	const bundled = "packages/coding-agent/src/task/commands.ts";
	const templates = xcshFile(bundled).matchAll(/\{ name: "([^"]+)\.md", content: /g);
	for (const match of templates) candidates.push({ name: match[1], path: bundled });
	for (const path of pathsAt(
		root,
		baseline.xcsh.commit,
		".xcsh/commands",
		".xcsh/skills",
		"packages/coding-agent/src/task/commands",
	)) {
		const skill = path.match(/\/([^/]+)\/SKILL\.md$/);
		const command = path.match(/\/commands\/([^/]+)\.md$/);
		if (skill) candidates.push({ name: `skill:${skill[1]}`, path });
		else if (command) candidates.push({ name: command[1], path });
	}
	return candidates.map(({ name, path }) => ({
		uri: xcshLink(path),
		revision: baseline.xcsh.commit,
		disposition: { command: `/${name}` },
		details: {
			verify:
				"Inspect completion in a fresh TUI under the appropriate context and plugin state. Dismiss the composer without submitting.",
		},
	}));
}

function marketplaceInventory(checkout: string): Entry[] {
	const { commit, repository } = baseline.marketplace;
	const catalogPath = ".xcsh-plugin/marketplace.json";
	const read = (path: string) => git(checkout, "show", `${commit}:${path}`);
	const catalog = JSON.parse(read(catalogPath)) as { plugins: Array<{ name: string; source: string }> };
	return catalog.plugins.map(plugin => {
		const dir = plugin.source.replace(/^\.\//, "");
		const manifestPath = `${dir}/.xcsh-plugin/plugin.json`;
		const manifest = JSON.parse(read(manifestPath)) as {
			version: string;
			extensions?: string[];
			lifecycle?: unknown;
		};
		const doc = `docs/en/plugins/${plugin.name}.mdx`;
		const entries = pathsAt(
			checkout,
			commit,
			doc,
			`${dir}/commands`,
			`${dir}/skills`,
			`${dir}/tools`,
			`${dir}/src`,
			`${dir}/scripts`,
		)
			.filter(
				path =>
					path === doc ||
					/\/commands\/.*\.md$|\/SKILL\.md$|\/tools\/[^/]+$|\/scripts\/[^/]*setup[^/]*$|\/src\/.*\.ts$/.test(path),
			)
			.flatMap(path => {
				const content = read(path);
				if (path.includes("/src/") && !/register(?:Tool|Command|Integration)\(|setup:\s/.test(content)) return [];
				const command = path.match(/\/commands\/([^/]+)\.md$/)?.[1];
				const skill = path.match(/\/([^/]+)\/SKILL\.md$/)?.[1];
				let disposition: Disposition;
				if (command || skill) {
					disposition = { command: command ? `/${command}` : `/skill:${skill}` };
				} else {
					disposition = {
						reason:
							"Registration or setup reference. Needs the enabled plugin and its isolated service prerequisites.",
					};
				}
				return [
					{
						uri: `https://github.com/${repository}/blob/${commit}/${path}`,
						revision: commit,
						sha256: sha(content),
						disposition,
					},
				];
			});
		return {
			uri: `https://github.com/${repository}/blob/${commit}/${manifestPath}`,
			revision: commit,
			disposition:
				plugin.name === "artex"
					? { case: "missing-artex" }
					: {
							reason:
								"Discoverable from the pinned catalog. Live capability behavior depends on installation, setup and isolated service prerequisites.",
						},
			details: {
				name: plugin.name,
				version: manifest.version,
				extensions: manifest.extensions,
				lifecycle: manifest.lifecycle,
				entries,
			},
		};
	});
}

function validateCases() {
	const ids = new Set<string>();
	const prompts = new Set<string>();
	const actions = new Set(["stay", "implement", "fresh", "cancel"]);
	for (const item of library.cases) {
		if (!/^[a-z][a-z0-9-]+$/.test(item.id) || ids.has(item.id))
			throw new Error(`Invalid or duplicate case ${item.id}`);
		if (!item.prompt.trim() || prompts.has(item.prompt)) throw new Error(`Missing or duplicate prompt ${item.id}`);
		if (!item.sources.length || item.sources.some(uri => !/^(xcsh|https):\/\//.test(uri)))
			throw new Error(`Missing sources for ${item.id}`);
		if (!item.approvals.length || item.approvals.some(value => !actions.has(value)))
			throw new Error(`Unknown approval in ${item.id}`);
		if (
			![item.fixture, item.scope, item.outcome, item.cleanup, ...item.checks].every(value => value.trim()) ||
			!item.checks.length
		) {
			throw new Error(`Incomplete fixture or oracle for ${item.id}`);
		}
		ids.add(item.id);
		prompts.add(item.prompt);
	}
	for (const item of research.cases) {
		if (!/^[a-z][a-z0-9-]+$/.test(item.id) || ids.has(item.id))
			throw new Error(`Invalid or duplicate research case ${item.id}`);
		if (!item.prompt.trim() || prompts.has(item.prompt) || !item.check.trim())
			throw new Error(`Missing or duplicate wording or outcome for ${item.id}`);
		if (!item.sources.length || !item.research.length || item.sources.some(uri => !/^(xcsh|https):\/\//.test(uri)))
			throw new Error(`Missing sources or research requirements for ${item.id}`);
		ids.add(item.id);
		prompts.add(item.prompt);
	}
}

const [marketplace, output] = Bun.argv.slice(2);
if (!marketplace || !output || Bun.argv.length !== 4) {
	throw new Error("Usage: bun packages/coding-agent/scripts/plan-mode-inventory.ts MARKETPLACE_CHECKOUT OUTPUT_JSON");
}
validateCases();
verifyBaseline();
const releaseSources = JSON.parse(xcshFile("tools/corpus-sources.json"));
const consoleCases = consoleInventory();
const api = apiInventory(releaseSources.api.commit);
const docs = await docsInventory();
const slash = slashInventory();
const tools = toolInventory();
const plugins = marketplaceInventory(resolve(marketplace));
await Bun.write(
	output,
	`${JSON.stringify(
		{
			baseline,
			releaseSources,
			console: consoleCases,
			api,
			docs,
			slash,
			tools,
			plugins,
			cases: library.cases,
			planningCases: research.cases,
		},
		null,
		2,
	)}\n`,
);
console.log(
	JSON.stringify({
		consoleResources: consoleCases.resources,
		consoleWorkflows: consoleCases.workflowCount,
		consoleCreateReadUpdate: consoleCases.workflowCases.reduce((sum, test) => sum + test.checks.length, 0),
		apiEntries: api.length,
		docs: docs.length,
		slash: slash.length,
		tools: tools.length,
		plugins: plugins.length,
		cases: library.cases.length,
		planningCases: research.cases.length,
	}),
);
