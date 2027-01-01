import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { appendFile, mkdir, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { visibleWidth } from "@f5-sales-demo/pi-tui";
import { getAgentDbPath } from "@f5-sales-demo/pi-utils";
import { LOGIN_HANDOFF_ENV, serializeLoginHandoff } from "@f5-sales-demo/xcsh-f5-core/login";
import { parseDocument } from "yaml";
import { liteLLMGateway } from "../src/config/litellm-audit";
import { contextRequiredMessage } from "../src/routing/context-admission";
import { TENANT_OVERVIEW_TOOL } from "../src/routing/tenant-overview-intent";
import {
	TENANT_IDM_PATH,
	TENANT_SETTINGS_PATH,
	VIRTUAL_SITE_REFERENCES_FORMAT,
} from "../src/services/tenant-overview-paths";
import { MANAGED_TENANTS_PATH } from "../src/services/xcsh-delegated-access";
import { NAMESPACE_PATH } from "../src/services/xcsh-namespace";
import { AuthStorage } from "../src/session/auth-storage";
import type { ContextChangeEntry, FileEntry, SessionHeader } from "../src/session/session-manager";
import { seedLiteLLMQualifications } from "../test/helpers/litellm-qualification";
import {
	credentials,
	modelKey,
	namedVirtualSitePath,
	namespaceFixture,
	profileIds,
	publicIpPath,
	type Route,
	referencedLoadBalancerPath,
	savedProfile,
	startupModelIds,
	startupTranscriptToolPath,
	virtualSitePath,
} from "./context-namespace-uat-fixture";
import { inventoryCoverageInteractions, inventoryRouteInteractions } from "./inventory-route-interactions";
import { createTerminalUatProfile, parseTerminalUatVariant } from "./terminal-uat-profile";

const args = process.argv.slice(2);
const herdrMode = args.includes("--herdr");
const narrow = args.includes("--narrow");
const searchOnly = args.includes("--search-only");
const consoleSearch = args.includes("--console-search");
const inventoryNavigation = args.includes("--inventory-navigation");
const inventoryCoverage = args.includes("--inventory-coverage");
const inventoryInteractions = args.includes("--inventory-interactions");
const startupTranscript = args.includes("--startup-transcript");
const consoleRouting = args.includes("--console-routing");
const tenantOverviewOnly = args.includes("--tenant-overview");
const captureOverview = args.includes("--capture-overview");
const [output, ...positional] = args.filter(
	arg =>
		![
			"--herdr",
			"--narrow",
			"--search-only",
			"--console-search",
			"--inventory-navigation",
			"--inventory-coverage",
			"--inventory-interactions",
			"--startup-transcript",
			"--console-routing",
			"--tenant-overview",
			"--capture-overview",
		].includes(arg),
);
const executable = positional[0]?.startsWith("--") ? undefined : positional.shift();
const variantArgs = positional;
const executableStartupTimeout = executable || inventoryInteractions ? 45_000 : undefined;
if (
	!output ||
	(herdrMode && process.env.HERDR_ENV !== "1") ||
	(narrow && !herdrMode) ||
	((inventoryCoverage || inventoryInteractions) && herdrMode) ||
	(captureOverview && (herdrMode || !tenantOverviewOnly))
)
	throw new Error(
		"Usage: bun scripts/context-namespace-uat.ts OUTPUT_DIRECTORY [INSTALLED_EXECUTABLE] [--herdr [--narrow]] [--search-only | --console-search | --console-routing | --inventory-navigation | --inventory-coverage | --inventory-interactions | --startup-transcript | --tenant-overview] [--capture-overview] [--size SIZE --theme THEME --symbols SYMBOLS]",
	);
const variant = {
	...parseTerminalUatVariant(variantArgs),
	...(variantArgs.includes("--size")
		? {}
		: startupTranscript
			? { columns: 76, rows: 40 }
			: { columns: 120, rows: 34 }),
};
const { rows, columns } = variant;
const native = herdrMode ? undefined : await import("@f5-sales-demo/pi-natives");
const capture = herdrMode ? undefined : await import("./terminal-capture");
const checkoutRevision = execFileSync("git", ["rev-parse", "HEAD"], { cwd: import.meta.dir, encoding: "utf8" }).trim();
const loginPickerLabel = "Choose an F5 login profile";
const enter = "\r";
const esc = "\x1b";
const down = "\x1b[B";
const up = "\x1b[A";
const tab = "\t";
const shiftTab = "\x1b[Z";
const pageUp = "\x1b[5~";
const pageDown = "\x1b[6~";
const expandTool = "\x0f";
const left = "\x1b[D";
const right = "\x1b[C";
const backspace = "\x7f";
const bracketedPaste = "\x1b[200~";
const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
const scratch = await mkdtemp(join(tmpdir(), "xcsh-namespace-uat-tls-"));
const certificate = join(scratch, "certificate.pem");
const key = join(scratch, "key.pem");

type Profile = Awaited<ReturnType<typeof createTerminalUatProfile>>;
type Fixture = ReturnType<typeof namespaceFixture>;

async function waitFor<T>(
	check: () => T | undefined | false | Promise<T | undefined | false>,
	label: string,
	timeout = 15_000,
): Promise<T> {
	const deadline = performance.now() + timeout;
	do {
		const result = await check();
		if (result) return result;
		await Bun.sleep(30);
	} while (performance.now() < deadline);
	throw new Error(`Timed out waiting for ${label}`);
}

function viewportContains(view: string, text: string): boolean {
	if (view.includes(text)) return true;
	// Dialogs put a border on each line, including wrapped text at narrow widths.
	return view
		.split("\n")
		.map(line => line.trim().replace(/^(?:[│|]|[╰+][─-])\s*|\s*[│|]$/g, ""))
		.join(" ")
		.replace(/\s+/g, " ")
		.includes(text);
}

function applicationArgs(profile: Profile, flags: string[], resume?: string[], useSessionDir = true) {
	const args = executable ? [executable] : profile.args.slice(0, 2);
	const common = profile.args.slice(2);
	if (flags.includes("--tools")) common.splice(common.indexOf("--no-tools"), 1);
	if (resume) args.push("resume", ...resume);
	if (resume || !useSessionDir) {
		const sessionDir = common.indexOf("--session-dir");
		common.splice(sessionDir, 2);
	}
	return [...args, ...common, ...flags];
}

function terminalSession(profile: Profile, flags: string[], resume?: string[], useSessionDir = true) {
	const args = applicationArgs(profile, flags, resume, useSessionDir);
	const command = ["env", "-i", ...Object.entries(profile.env).map(([k, v]) => `${k}=${v}`), ...args]
		.map(quote)
		.join(" ");
	if (herdrMode) return herdrSession(profile, command);
	if (!native || !capture) throw new Error("Missing PTY capture dependencies");
	const terminal = capture.createCaptureTerminal(columns, rows);
	const pty = new native.PtySession();
	let updates = Promise.resolve();
	let ended = false;
	const bracketedPaste = "\x1b[?2004h";
	let outputTail = "";
	let editorGeneration = 0;
	const done = pty
		.start(
			{ command, cwd: profile.cwd, cols: columns, rows, timeoutMs: inventoryInteractions ? 600_000 : 180_000 },
			(_error, chunk) => {
				const received = outputTail + chunk;
				editorGeneration += received.split(bracketedPaste).length - 1;
				outputTail = received.slice(1 - bracketedPaste.length);
				updates = updates.then(() => new Promise<void>(resolve => terminal.write(chunk, resolve)));
			},
		)
		.finally(() => {
			ended = true;
		});
	const screen = () =>
		Array.from(
			{ length: terminal.rows },
			(_, row) =>
				terminal.buffer.active.getLine(terminal.buffer.active.viewportY + row)?.translateToString(true) ?? "",
		).join("\n");
	const wait = (
		label: string,
		match: (view: string) => boolean = view => viewportContains(view, label),
		timeout?: number,
	) =>
		waitFor(
			async () => {
				await updates;
				if (ended) throw new Error("Terminal exited");
				return match(screen());
			},
			label,
			timeout,
		);
	const send = (...keys: string[]) => {
		for (const key of keys) pty.write(key === esc ? "\x1b[27u" : key);
	};
	return {
		screen,
		ansi: () => capture.terminalViewportAnsi(terminal).join("\n"),
		wait,
		send,
		resize(cols: number, height: number) {
			terminal.resize(cols, height);
			pty.resize(cols, height);
		},
		async command(text: string) {
			send(text);
			await wait(`command in editor: ${text.split(/\s+/).slice(0, 2).join(" ")}`, view =>
				view.includes(text.slice(0, 24)),
			);
			send(enter);
		},
		generation: () => editorGeneration,
		ready: (after = 0) => wait("editor input", () => editorGeneration > after, executableStartupTimeout),
		async close() {
			if (!ended) pty.kill();
			try {
				await done;
				await updates;
			} finally {
				terminal.dispose();
			}
		},
	};
}

const herdr = (...args: string[]) => execFileSync("herdr", args, { encoding: "utf8", timeout: 10_000 });
const herdrKeys = new Map([
	[enter, "enter"],
	[esc, "esc"],
	[down, "down"],
	[up, "up"],
	[tab, "tab"],
	[shiftTab, "shift+tab"],
	[pageUp, "pageup"],
	[pageDown, "pagedown"],
	[expandTool, "ctrl+o"],
	[left, "left"],
	[right, "right"],
	[backspace, "backspace"],
	["\x15", "ctrl+u"],
]);

function herdrSession(profile: Profile, command: string) {
	const current = JSON.parse(herdr("pane", "current", "--current")).result.pane;
	const env = ["--cwd", profile.cwd, "--no-focus", "--env", `ZDOTDIR=${profile.root}`];
	const created = narrow
		? JSON.parse(herdr("pane", "split", "--current", "--direction", "right", ...env)).result
		: JSON.parse(
				herdr("tab", "create", "--workspace", current.workspace_id, "--label", "xcsh interaction audit", ...env),
			).result;
	const pane = (narrow ? created.pane : created.root_pane).pane_id as string;
	const ansi = () => herdr("pane", "read", pane, "--source", "visible", "--ansi", "--raw");
	const screen = () => Bun.stripANSI(ansi());
	const wait = (
		label: string,
		match: (view: string) => boolean = view => viewportContains(view, label),
		timeout?: number,
	) => waitFor(() => match(screen()), label, timeout);
	const send = (...inputs: string[]) => {
		for (const input of inputs) {
			const key = herdrKeys.get(input) ?? (/^[a-z0-9]$/.test(input) ? input : undefined);
			if (key) herdr("pane", "send-keys", pane, key);
			else if (input.startsWith(bracketedPaste))
				herdr("pane", "send-text", pane, input.slice(bracketedPaste.length, -6));
			else herdr("pane", "send-text", pane, input);
		}
	};
	const close = async () => {
		if (narrow) herdr("pane", "close", pane);
		else herdr("tab", "close", created.tab.tab_id);
	};
	let closed = false;
	let inputGeneration = "";
	const started = wait("XCSH_AUDIT_SHELL").then(() => {
		herdr("pane", "run", pane, command);
	});
	return {
		ansi,
		screen,
		wait,
		send,
		resize: undefined,
		async command(text: string) {
			send(text);
			await wait(`command in editor: ${text.split(/\s+/).slice(0, 2).join(" ")}`, view => {
				const lines = view.split("\n");
				const editorTop = lines.findLastIndex(line => /^[╭+][─-]/.test(line));
				return editorTop >= 0 && viewportContains(lines.slice(editorTop + 1).join("\n"), text.slice(0, 24));
			});
			send(enter);
		},
		generation: () => {
			inputGeneration = screen();
			return 1;
		},
		async ready(after = 0) {
			await started;
			await wait(
				"editor input",
				view =>
					view !== (after ? inputGeneration : "") &&
					view.split("\n").some(line => /^[╰+][─-] .*[─-][╯+]$/.test(line.trimEnd())),
				executableStartupTimeout,
			);
		},
		async close() {
			if (closed) return;
			closed = true;
			try {
				await started;
			} finally {
				await close();
			}
		},
	};
}

async function journals(root: string) {
	const result: {
		file: string;
		header: SessionHeader;
		state: ContextChangeEntry | undefined;
		entries: FileEntry[];
	}[] = [];
	for (const file of (await readdir(root, { recursive: true })).sort()) {
		if (!file.endsWith(".jsonl")) continue;
		const source = await readFile(join(root, file), "utf8");
		const entries = source
			.slice(0, source.lastIndexOf("\n") + 1)
			.trim()
			.split("\n")
			.filter(Boolean)
			.map(line => JSON.parse(line) as FileEntry);
		const header = entries[0];
		if (header?.type !== "session") continue;
		const state = entries.findLast((entry): entry is ContextChangeEntry => entry.type === "login_change");
		result.push({ file, header, state, entries });
	}
	return result;
}

async function appendTranscriptMarker(
	root: string,
	session: Awaited<ReturnType<typeof journals>>[number],
	marker: string,
) {
	const file = join(root, session.file);
	const entries = (await readFile(file, "utf8"))
		.trim()
		.split("\n")
		.map(line => JSON.parse(line) as FileEntry);
	const parentId = entries.at(-1)?.id;
	if (!parentId) throw new Error(`Cannot mark empty journal ${session.file}`);
	await appendFile(
		file,
		`${JSON.stringify({
			type: "custom_message",
			customType: "fixture-transcript-marker",
			content: marker,
			display: true,
			attribution: "agent",
			id: randomUUID(),
			parentId,
			timestamp: new Date().toISOString(),
		})}\n`,
	);
}

const receipts: { name: string; reads: number; writes: number; modelRequests?: number }[] = [];
/** Return the inverse-video cell within the search field, including an end-of-line space. */
function caretOffset(line: string, prefix: string): number {
	let inverse = false;
	let content = "";
	const inverseColumns: number[] = [];
	for (const part of line.split(/(\x1b\[[0-9;]*m)/)) {
		if (part.startsWith("\x1b[")) {
			for (const code of part.slice(2, -1).split(";")) {
				if (code === "" || code === "0" || code === "27") inverse = false;
				else if (code === "7") inverse = true;
				else if (["38", "48", "58"].includes(code)) break;
			}
		} else {
			if (inverse && part) inverseColumns.push(content.length);
			content += part;
		}
	}
	const start = content.indexOf(prefix);
	if (start < 0) return -1;
	const column = inverseColumns.find(index => index >= start + prefix.length);
	return column === undefined ? -1 : column - start - prefix.length;
}

async function searchInteractions(fixture: Fixture, profile: Profile) {
	fixture.options.familyCatalog = true;
	await configureLiteLLM(fixture, profile);
	let app = terminalSession(profile, []);
	const steps: object[] = [];
	const failures: string[] = [];
	const observe = async () => ({
		visible: app.screen(),
		ansi: app.ansi(),
		requests: fixture.requests.length,
		journal: (await journals(profile.root)).map(({ header, state }) => ({
			binding: header.loginBinding,
			namespace: state?.namespace,
		})),
	});
	const edit = async (label: string, prefix: string, first: string, second: string, suffix: string) => {
		const query = first + second;
		for (const [input, expected, cursor] of [
			[first, first, 1],
			[second, query, 2],
			[left, query, 1],
			["x", `${first}x${second}`, 2],
			[backspace, query, 1],
			[right, query, 2],
			[`${bracketedPaste}${suffix}\x1b[201~`, query + suffix, 2 + suffix.length],
		] as const) {
			const before = await observe();
			app.send(input);
			try {
				await app.wait(`${label} query ${expected}`, view =>
					view.split("\n").some(line => {
						const start = line.indexOf(prefix);
						return start >= 0 && line.slice(start + prefix.length).replace(/[\s│|]+$/, "") === expected;
					}),
				);
			} catch (cause) {
				steps.push({ label, input, before, after: await observe() });
				throw cause;
			}
			const caret = () => {
				const line = app
					.ansi()
					.split("\n")
					.find(line => Bun.stripANSI(line).includes(prefix + expected));
				return line ? caretOffset(line, prefix) : -1;
			};
			try {
				await waitFor(() => caret() === cursor, `${label} caret ${cursor}`, 420);
			} catch {
				failures.push(
					`${label} after ${JSON.stringify(herdrKeys.get(input) ?? input)}: expected caret ${cursor}, got ${caret()}`,
				);
			}
			const after = await observe();
			steps.push({ label, input: herdrKeys.get(input) ?? input, query: expected, caret: caret(), before, after });
		}
	};
	try {
		await app.ready();
		await app.wait(
			"configured model and context guidance",
			view => view.includes("OpenAI · LiteLLM") && view.includes("Optional F5 XC setup"),
		);
		await app.command("/login");
		await app.wait(loginPickerLabel);
		app.send(enter);
		await app.wait("Search managed tenants:");
		app.send(enter);
		await app.wait("127:default");
		await app.command("/namespace");
		await app.wait("Search namespaces:");
		await edit("namespace", "Search namespaces: ", "w", "e", "st");
		await app.wait("west-internal");
		assert.ok(
			!app
				.screen()
				.split("\n")
				.some(line => /[│|] *east *[│|]/.test(line)),
			"East row filtered out",
		);
		const beforeNamespace = fixture.requests.length;
		await app.wait("Enter: use namespace");
		app.send(enter);
		await app.wait("127:west");
		assert.equal(
			fixture.requests.slice(beforeNamespace).filter(request => request.path === `${NAMESPACE_PATH}/west`).length,
			1,
		);
		const west = await waitFor(
			async () =>
				(await journals(profile.root)).find(
					({ header, state }) =>
						header.loginBinding?.profileId === profileIds.delegated &&
						header.loginBinding.tenant.kind === "operating" &&
						state?.namespace === "west",
				),
			"operating west journal",
		);
		await app.wait("closed namespace", view => !view.includes("Search namespaces:"));
		await app.command("/namespace");
		await app.wait("Search namespaces:");
		app.send(esc);
		await app.wait("closed namespace", view => !view.includes("Search namespaces:"));
		await app.command("/tenant");
		await app.wait("Search managed tenants:");
		await edit("tenant", "Search managed tenants: ", "a", "l", "pha");
		await waitFor(
			() => fixture.requests.some(request => request.search === "alpha"),
			"Tenant query reached discovery",
		);
		await app.wait("alpha result", view => view.split("\n").some(line => /[│|]\s*alpha(?:\s|$)/.test(line)));
		app.send(down);
		await app.wait("Full name: alpha-id");
		app.send(enter);
		await app.wait("alpha:default");
		await app.command("/namespace use alpha-only");
		await app.wait("alpha:alpha-only");
		await waitFor(
			async () =>
				(await journals(profile.root)).find(
					({ header, state }) =>
						header.loginBinding?.profileId === profileIds.delegated &&
						header.loginBinding.tenant.kind === "managed" &&
						header.loginBinding.tenant.tenantId === "alpha-id" &&
						state?.managedRoute === "alpha",
				),
			"managed alpha journal",
		);
		await app.command("/login");
		await app.wait(loginPickerLabel);
		app.send("Operating tenant");
		await app.wait("Search: Operating tenant");
		await app.wait("Enter: use saved scope");
		app.send(enter);
		await app.wait("127:west");
		const resumed = await journals(profile.root);
		assert.equal(resumed.filter(({ state }) => state?.namespace === "west").length, 1);
		assert.equal(resumed.find(({ state }) => state?.namespace === "west")?.header.id, west.header.id);
		await app.command("/login");
		await app.wait(loginPickerLabel);
		await edit("profile", "Search: ", "1", "2", "7");
		app.send(esc);
		await app.wait(
			"cleared profile search",
			view => view.includes(loginPickerLabel) && !view.includes("Search: 127"),
		);
		app.send(esc);
		await app.wait("closed profile", view => !view.includes(loginPickerLabel));
		await app.command("/model");
		await app.wait("Model providers");
		app.send(down, enter);
		await app.wait("Add Model Provider", view => view.includes("Choose a provider to connect."));
		await app.wait("ChatGPT connection selected", view => /[│|]\s*[❯>]\s+ChatGPT Plus\/Pro/.test(view));
		app.send(esc);
		await app.wait("returned to model providers", view => view.includes("Model providers"));
		app.send(esc);
		await app.wait("closed provider setup", view => !view.includes("Model providers"));
		app.send("editor focus restored");
		await app.wait("editor focus restored");
		await app.close();
		const [, balanced] = startupModelIds;
		app = terminalSession(profile, ["--model-family", "litellm/openai"]);
		await app.ready();
		await app.wait("OpenAI · LiteLLM");
		await app.command("/model");
		await app.wait("Model providers");
		app.send(enter);
		await app.wait("Model families");
		await edit("model", "Search families: ", "o", "p", "enai");
		app.send(esc);
		await app.wait("cleared model search", view => !view.includes("Search families: openai"));
		app.send(esc);
		await app.wait("returned to providers", view => view.includes("Model providers"));
		app.send(enter);
		await app.wait("Model families");
		await app.wait("Enter: select family");
		assert.ok(app.screen().includes(balanced));
		assert.equal(fixture.modelRequests.filter(request => request.method === "POST").length, 0);
		app.send(enter);
		await app.wait(
			"family saved and editor restored",
			view => !view.includes("Search families:") && view.includes("Model family saved."),
		);
		await app.command("Reply with the fixture route marker.");
		await app.wait("AUDIT_ROUTE_OK");
		assert.deepEqual(
			fixture.modelRequests.filter(request => request.method === "POST"),
			[{ method: "POST", path: "/v1/responses", model: balanced }],
		);
		await waitFor(async () => {
			for (const { file } of await journals(profile.root)) {
				const content = await readFile(join(profile.root, file), "utf8");
				if (content.includes(`"model":"litellm/${balanced}"`) && content.includes("AUDIT_ROUTE_OK")) return true;
			}
			return false;
		}, "journaled selected LiteLLM model");
	} catch (cause) {
		steps.push({ failure: cause instanceof Error ? cause.message : String(cause), observed: await observe() });
		throw cause;
	} finally {
		await app.close();
		await Bun.write(
			join(output, "search-observations.json"),
			JSON.stringify({ steps, failures, modelRequests: fixture.modelRequests }, null, 2),
		);
		for (const failure of failures) console.log(failure);
	}
	return failures;
}

async function runConsoleSearch(fixture: Fixture, profile: Profile) {
	fixture.options.familyCatalog = true;
	await configureLiteLLM(fixture, profile);
	const app = terminalSession(profile, []);
	try {
		await app.ready();
		await app.wait("OpenAI · LiteLLM");
		const count = fixture.requests.length;
		await app.command("/console search tab-ea0aaa911f83575350b2");
		await app.wait("Console catalog matches");
		await app.wait("Active [navigation]");
		app.resize?.(56, 34);
		await app.wait("Active [navigation]");
		app.send(esc);
		await app.wait("Console catalog closed", view => !view.includes("Console catalog matches"));
		await app.command("/console search spec.app_firewall --collection api-fields");
		await app.wait("spec.app_firewall [api-fields]");
		assert.equal(fixture.requests.length, count, "Console search dispatched an API request");
		assert.deepEqual(
			fixture.modelRequests.filter(call => call.method !== "GET"),
			[],
			"Console search dispatched a model inference request",
		);
		const name = app.resize ? "console search and resize" : "console search";
		receipts.push({ name, reads: 0, writes: 0 });
		console.log(`PASS ${name}`);
	} finally {
		await app.close();
	}
}

async function runInventoryNavigation(fixture: Fixture, profile: Profile) {
	const db = getAgentDbPath(profile.agentDir);
	await mkdir(join(db, ".."), { recursive: true });
	const auth = await AuthStorage.create(db);
	try {
		await auth.set("openai-codex", {
			type: "oauth",
			access: "fixture-access",
			refresh: "fixture-refresh",
			accountId: "123456789012",
			expires: Date.now() + 3_600_000,
		});
	} finally {
		auth.close();
	}
	const preload = join(profile.root, "inventory-provider-fixture.ts");
	const unexpectedProviderCall = join(profile.root, "unexpected-provider-request");
	await Bun.write(
		preload,
		`
		const original = fetch;
		globalThis.fetch = async (input, options) => {
			const url = new URL(input instanceof Request ? input.url : input);
			if (url.origin === ${JSON.stringify(fixture.server.url.origin)}) return original(input, options);
			if (url.hostname === "registry.npmjs.org") return Response.json({ version: "0.159.0" });
			if (url.hostname === "chatgpt.com") {
				if (url.pathname === "/backend-api/codex/models" && options?.method === "GET")
					return Response.json({
					models: [
						{ slug: "gpt-6-luna" },
						{ slug: "gpt-6.1-terra" },
						{ slug: "gpt-6.2-sol" },
						{ slug: "gpt-6.3-astra", default_reasoning_level: "high", supported_reasoning_levels: [{ effort: "high" }] },
					],
				});
				await Bun.write(${JSON.stringify(unexpectedProviderCall)}, url.pathname);
			}
			return new Response(null, { status: 503 });
		};
	`,
	);
	profile.env.BUN_OPTIONS = `--preload ${preload}`;
	const app = terminalSession(profile, [
		"--login-profile",
		profileIds.delegated,
		"--model-family",
		"openai-codex/openai",
	]);
	const command = "/inventory waap load-balancers http-load-balancers";
	const click = (label: string) => {
		const lines = app.screen().split("\n");
		const row = lines.findIndex(line => line.includes(label));
		assert.ok(row >= 0, `Mouse target missing: ${label}`);
		const col = visibleWidth(lines[row]!.slice(0, lines[row]!.indexOf(label))) + 1;
		app.send(`\x1b[<0;${col};${row + 1}M`, `\x1b[<0;${col};${row + 1}m`);
	};
	try {
		await app.ready();
		await app.wait(":default");
		await app.wait("Choose an application namespace");
		if (inventoryCoverage) {
			await inventoryCoverageInteractions(
				fixture,
				app,
				async () => (await journals(profile.root)).flatMap(journal => journal.entries),
				join(output, "inventory-coverage-receipt.json"),
				checkoutRevision,
				{ columns, rows },
			);
			assert.equal(await Bun.file(unexpectedProviderCall).exists(), false);
			assert.deepEqual(fixture.failures, []);
			return;
		}
		const baseline = fixture.requests.length;

		app.send("/inventory", " ");
		await app.wait("Administration");
		assert.doesNotMatch(app.screen(), /Console inventory ›/);
		app.send("waa");
		await app.wait("Web App & API Protection");
		app.send(tab);
		await app.wait("API Security");
		app.send("load-b");
		await app.wait("Load Balancers", view => view.includes("waap load-b") && view.includes("Load Balancers"));
		app.send(down, enter);
		await app.wait("Origin Pools");
		assert.equal(fixture.requests.length, baseline);
		app.send("\x15");
		await app.wait("closed completions", view => !view.includes("Origin Pools"));

		await app.command("/inventory");
		await app.wait("Console inventory");
		app.send("web app");
		await app.wait("Web App & API Protection");
		app.send(enter);
		await app.wait("API Security");
		app.send("shared objects");
		await app.wait("Shared Objects ›");
		app.send(enter);
		await app.wait("Authorization Server");
		app.send("back");
		await app.wait("filtered Back choice", view => view.includes("1 of") && view.includes("‹ Back"));
		app.send(enter);
		await app.wait("API Security");
		click("API Security");
		await app.wait("API Discovery Policies");
		app.send(esc);
		await app.wait("closed wizard", view => !view.includes("API Discovery Policies"));
		assert.equal(fixture.requests.length, baseline);

		await app.command("/inventory waap missing");
		await app.wait("Usage");
		await app.command(`${command} --namespace`);
		await app.wait("Usage");
		assert.equal(fixture.requests.length, baseline);

		app.send("/inventory waap load-b");
		await app.wait("Load Balancers");
		click("Load Balancers");
		await app.wait("Origin Pools");
		assert.equal(fixture.requests.length, baseline);
		app.send("http-load-balancers");
		await app.wait("HTTP Load Balancers");
		app.send(enter);
		const listPath = (namespace: string) => `/api/config/namespaces/${namespace}/http_loadbalancers`;
		await waitFor(
			() => fixture.requests.some(request => request.path === listPath("default")),
			"active namespace read",
		);
		await app.wait("HTTP Load Balancers");

		app.send(command, " ");
		await app.wait("--namespace");
		app.send("--namespace", " ");
		await app.wait("Active namespace");
		app.send("app-common", enter);
		await waitFor(
			() => fixture.requests.some(request => request.path === listPath("app-common")),
			"explicit namespace read",
		);
		const aggregate = fixture.requests.length;
		await app.command(`${command} --all-namespaces`);
		await waitFor(
			() => fixture.requests.slice(aggregate).some(request => request.path === listPath("east")),
			"aggregate read",
		);
		await app.wait("All namespaces");
		assert.ok(fixture.requests.slice(aggregate).some(request => request.path === NAMESPACE_PATH));
		assert.equal(fixture.modelRequests.length, 0);
		assert.equal(await Bun.file(unexpectedProviderCall).exists(), false);
		assert.deepEqual(fixture.failures, []);
		const requests = fixture.requests.slice(baseline);
		assert.ok(requests.every(request => request.method === "GET"));
		const name = `inventory navigation at ${columns}×${rows}`;
		receipts.push({ name, reads: requests.length, writes: 0 });
		console.log(`PASS ${name}`);
	} catch (error) {
		throw new Error(`${error}\n${app.screen()}\n${JSON.stringify(fixture.requests)}`, { cause: error });
	} finally {
		await app.close();
	}
}

async function configureLiteLLM(fixture: Fixture, profile: Profile) {
	const baseUrl = new URL("/v1", fixture.server.url).href;
	const gateway = liteLLMGateway(baseUrl, modelKey, { catalog: baseUrl });
	seedLiteLLMQualifications(profile.agentDir, gateway, startupModelIds);
	const config = join(profile.agentDir, "config.yml");
	const settings = parseDocument(await Bun.file(config).text());
	settings.setIn(["routing", "defaultModelFamily"], "litellm/openai");
	await Bun.write(config, String(settings));
	await Bun.write(
		join(profile.agentDir, "models.yml"),
		JSON.stringify({
			configVersion: 2,
			providers: {
				litellm: {
					baseUrl,
					api: "openai-completions",
					apiKey: modelKey,
					discovery: { type: "openai-compat", baseUrl },
				},
			},
		}),
	);
}

async function runConsoleRouting(fixture: Fixture, profile: Profile) {
	fixture.options.consoleRouting = true;
	fixture.options.familyCatalog = true;
	const printQuestion = "Read xcsh://console/http-load-balancer";
	const firstRead = fixture.requests.length;
	const firstModel = fixture.modelRequests.length;
	const printed = Bun.spawn(
		applicationArgs(profile, ["--print", printQuestion, "Show Console fields for spec.domains"]),
		{
			cwd: profile.cwd,
			env: profile.env,
			stdin: "ignore",
			stdout: "pipe",
			stderr: "pipe",
			timeout: 25_000,
		},
	);
	const [stdout, stderr, exit] = await Promise.all([
		new Response(printed.stdout).text(),
		new Response(printed.stderr).text(),
		printed.exited,
	]);
	assert.equal(exit, 0, stderr);
	assert.match(stdout, /^# HTTP Load Balancers\b/m, "Print mode must emit the local Markdown document");
	assert.match(stdout, /array<string>/, "Print mode must emit the subsequent field lookup");
	assert.deepEqual(
		fixture.requests.slice(firstRead),
		[],
		"Catalog print must work without any XC login profile or request",
	);
	assert.equal(fixture.modelRequests.slice(firstModel).filter(call => call.method === "POST").length, 0);
	console.log("PASS Console URI in print mode without a model");
	receipts.push({ name: "Console URI in print mode without a model", reads: 0, writes: 0, modelRequests: 0 });

	profile.env[LOGIN_HANDOFF_ENV] = serializeLoginHandoff({
		selection: {
			profileId: profileIds.delegated,
			origin: fixture.server.url.origin,
			tenant: { kind: "operating" },
			namespace: "default",
		},
		suppressInherited: true,
	});

	await configureLiteLLM(fixture, profile);
	const app = terminalSession(profile, []);
	let managed = false;
	async function turn(
		name: string,
		question: string,
		rendered: string,
		expected: [string, string][],
		modelRequests = 0,
		preceding?: { question: string; rendered: string },
	) {
		const previous = new Set(
			(await journals(profile.root)).flatMap(({ entries }) =>
				entries.flatMap(entry => ("id" in entry ? [entry.id] : [])),
			),
		);
		const network = fixture.requests.length;
		const inference = fixture.modelRequests.length;
		const queued = (view: string) =>
			view.split("\n").some(line => line.includes(question) && /^\s*(?:Steer|Follow-up):/.test(line));
		if (preceding) {
			const classifier = Promise.withResolvers<void>();
			fixture.options.consoleClassifierGate = classifier.promise;
			try {
				await app.command(preceding.question);
				await waitFor(
					() => fixture.modelRequests.slice(inference).some(call => call.question === preceding.question),
					`${name} classifier request`,
				);
				await app.command(question);
				await app.wait(`${name} queued prompt`, queued);
			} finally {
				fixture.options.consoleClassifierGate = undefined;
				classifier.resolve();
			}
			await app.wait(preceding.rendered);
		} else {
			await app.command(question);
		}
		await waitFor(async () => {
			for (const journal of await journals(profile.root)) {
				const user = journal.entries.find(
					entry =>
						entry.type === "message" &&
						entry.message.role === "user" &&
						entry.message.content === question &&
						!previous.has(entry.id),
				);
				if (!user || !("id" in user)) continue;
				const answer = journal.entries.find((entry, index) => {
					if (
						entry.type !== "custom_message" ||
						!entry.display ||
						(entry.customType !== "xcsh-console" && entry.customType !== "xcsh-inventory")
					)
						return false;
					let parent = entry.parentId;
					// Local turns may journal bookkeeping between the user message and display result.
					for (let i = index - 1; i >= 0; i--) {
						const previous = journal.entries[i]!;
						if (!("id" in previous) || previous.id !== parent) continue;
						if (previous.type !== "custom") return previous.id === user.id;
						parent = previous.parentId;
					}
					return false;
				});
				if (answer?.type !== "custom_message") continue;
				const output = answer.content || JSON.stringify(answer.details);
				assert.equal(typeof output, "string", name);
				assert(String(output).replace(/\s+/g, " ").includes(rendered), `${name} journal result`);
				assert.equal(journal.header.loginBinding?.profileId, profileIds.delegated, name);
				assert.deepEqual(
					journal.header.loginBinding?.tenant,
					managed ? { kind: "managed", tenantId: fixture.routes.alpha.id } : { kind: "operating" },
					name,
				);
				assert.equal(journal.state?.namespace, managed ? "app-common" : "default", name);
				return true;
			}
		}, `${name} committed result`);
		await app.wait(name, view => view.replace(/\s+/g, " ").includes(rendered) && (!preceding || !queued(view)));
		const calls = fixture.requests.slice(network);
		const reads = calls.filter(call => call.method === "GET");
		const writes = calls.filter(call => call.method !== "GET" && call.method !== "HEAD");
		const models = fixture.modelRequests.slice(inference).filter(call => call.method === "POST");
		assert.deepEqual(writes, [], name);
		assert.deepEqual(
			reads.map(({ route, path, credential }) => [route, path, credential]),
			expected.map(([route, path]) => [route, path, "delegated"]),
			name,
		);
		assert.equal(models.length, modelRequests, name);
		if (modelRequests)
			assert.deepEqual(
				models.map(({ model, context, question }) => [model, context, question]),
				[["gpt-6-luna", managed ? "managed" : "management", preceding?.question ?? question]],
				name,
			);
		receipts.push({ name, reads: reads.length, writes: writes.length, modelRequests });
		console.log(`PASS ${name}`);
	}
	try {
		await app.ready();
		await app.wait("OpenAI · LiteLLM");
		await turn("Console URI", "Read xcsh://console/http-load-balancer", "HTTP Load Balancers", []);
		await turn("Console field", "Show Console fields for spec.domains", "array<string>", []);
		await turn("Console ambiguity", "List origin pools", "Choose a Console destination", []);
		await turn("Operating list", "List HTTP load balancers in namespace default", "operating-fixture-web", [
			["operating", `${NAMESPACE_PATH}/default`],
			["operating", "/api/config/namespaces/default/http_loadbalancers"],
			["operating", "/api/config/namespaces/default/http_loadbalancers/operating-fixture-web"],
		]);
		fixture.options.invalidConsoleClassification = true;
		await turn(
			"Rejected classifier scope",
			"Which HTTP load balancers are currently listed?",
			"Give the exact namespace name",
			[],
			1,
		);
		await app.command("/tenant alpha@alpha-id");
		await app.wait("alpha:default");
		await app.command("/namespace use app-common");
		await app.wait("alpha:app-common");
		fixture.options.invalidConsoleClassification = false;
		managed = true;
		await turn("Managed list", "List HTTP load balancers in namespace app-common", "alpha-fixture-web", [
			["alpha", `${NAMESPACE_PATH}/app-common`],
			["alpha", "/api/config/namespaces/app-common/http_loadbalancers"],
			["alpha", "/api/config/namespaces/app-common/http_loadbalancers/alpha-fixture-web"],
		]);
		fixture.options.consoleRowSuffix = "utility-web";
		await turn(
			"Managed utility fallback",
			"Which HTTP load balancers are visible here?",
			"alpha-utility-web",
			[
				["alpha", `${NAMESPACE_PATH}/app-common`],
				["alpha", "/api/config/namespaces/app-common/http_loadbalancers"],
				["alpha", "/api/config/namespaces/app-common/http_loadbalancers/alpha-utility-web"],
			],
			1,
		);
		fixture.options.consoleRowSuffix = "queued-web";
		await turn(
			"Managed scope conflict queued during local classification",
			"List HTTP load balancers in managed tenant bravo",
			"The request targets a different tenant scope.",
			[
				["alpha", `${NAMESPACE_PATH}/app-common`],
				["alpha", "/api/config/namespaces/app-common/http_loadbalancers"],
				["alpha", "/api/config/namespaces/app-common/http_loadbalancers/alpha-queued-web"],
			],
			1,
			{ question: "Which HTTP load balancers are visible here?", rendered: "alpha-queued-web" },
		);
		fixture.options.consoleRowSuffix = "detail-web";
		await turn(
			"Managed named detail",
			"Inspect HTTP load balancer alpha-detail-web in namespace app-common",
			"alpha-detail-web",
			[
				["alpha", `${NAMESPACE_PATH}/app-common`],
				["alpha", "/api/config/namespaces/app-common/http_loadbalancers/alpha-detail-web"],
			],
		);
		fixture.options.deniedConsoleDetail = true;
		await turn(
			"Managed denied detail",
			"Inspect HTTP load balancer alpha-detail-web in namespace app-common",
			"access was denied",
			[
				["alpha", `${NAMESPACE_PATH}/app-common`],
				["alpha", "/api/config/namespaces/app-common/http_loadbalancers/alpha-detail-web"],
			],
		);
		await turn(
			"Managed scope conflict",
			"List HTTP load balancers in managed tenant bravo",
			"The request targets a different tenant scope.",
			[],
		);
		assert.deepEqual(fixture.failures, []);
	} finally {
		await app.close();
	}
}

async function runStartupTranscript(fixture: Fixture, profile: Profile) {
	const banner = "xcsh v";
	const hint = /Choose (?:an application )?namespace/;
	const tail = "Reply row 080";
	const family = "OpenAI · LiteLLM";
	const status = ":default";
	const flags = ["--tools", "xcsh_api"];
	const config = join(profile.agentDir, "config.yml");
	const assertTail = (view: string) => {
		assert(!view.includes(banner), "Startup banner is pinned at the live tail");
		assert(!hint.test(view), "Namespace guidance is pinned at the live tail");
		assert(view.includes(status), "Live namespace is missing from the composer");
	};
	fixture.options.startupTranscript = true;
	profile.env[LOGIN_HANDOFF_ENV] = serializeLoginHandoff({
		selection: {
			profileId: profileIds.delegated,
			origin: fixture.server.url.origin,
			tenant: { kind: "operating" },
			namespace: "default",
		},
		suppressInherited: true,
	});
	await configureLiteLLM(fixture, profile);
	const app = terminalSession(profile, flags);
	try {
		await app.ready();
		await app.wait("startup banner and default namespace", view => view.includes(banner) && hint.test(view));
		assert(app.screen().includes(family), "Startup model summary is missing");
		if (!herdrMode) assert(app.screen().includes("▒"), "Full logo is missing");
		await app.command("/namespace use app-common");
		await app.wait(
			"live startup guidance responds to namespace changes",
			view => view.includes(":app-common") && !hint.test(view),
		);
		await app.command("/namespace use default");
		await app.wait("startup guidance returns in default", view => view.includes(status) && hint.test(view));
		const before = fixture.requests.length;
		await app.command("Read the load balancers and reply with numbered rows.");
		await app.wait(tail);
		assert.deepEqual(
			fixture.requests
				.slice(before)
				.filter(request => request.path === startupTranscriptToolPath)
				.map(({ method, route }) => [method, route]),
			[["GET", "operating"]],
		);
		assertTail(app.screen());

		async function pageUntil(key: string, label: string, match: (view: string) => boolean) {
			for (let count = 0; count < 20; count++) {
				const previous = app.screen();
				if (match(previous)) return;
				app.send(key);
				await app.wait(label, view => (view !== previous && view.includes("Reply row")) || match(view));
			}
			throw new Error(`Could not reach ${label}`);
		}
		app.send(pageUp);
		await app.wait("Page Up from live tail", view => view.includes("Reply row") && !view.includes(tail));
		assertTail(app.screen());
		await pageUntil(pageUp, "startup history", view => view.includes(banner) && hint.test(view));
		assert(app.screen().includes(status), "Composer scrolled out of view");

		if (app.resize) {
			app.resize(29, rows);
			await app.wait(
				"compact logo and rewrapped historical hint",
				view => view.includes(banner) && /[│|]\s+F5\s+[│|]/.test(view) && view.includes("Choose namespace"),
			);
			app.resize(columns, rows);
			await app.wait(
				"full logo restored",
				view => view.includes("▒") && view.includes("Choose an application namespace"),
			);
			await pageUntil(pageDown, "tool disclosure", view => view.includes("Show details"));
			const lines = app.screen().split("\n");
			const row = lines.findIndex(line => line.includes("Show details"));
			assert(row >= 0, "Tool disclosure control is missing");
			const col = lines[row]!.indexOf("Show details") - 2;
			const click = `\x1b[<0;${col + 1};${row + 1}`;
			app.send(`${click}M`, `${click}m`);
			await app.wait("Hide details");
		} else {
			app.send(expandTool);
			await app.wait("Hide details");
		}
		app.send(enter);
		await app.wait("Show details");
		await pageUntil(pageDown, tail, view => view.includes(tail));
		assertTail(app.screen());
		if (app.resize) {
			app.send("\x1b[<64;5;5M");
			await app.wait("wheel up", view => view.includes("Reply row") && !view.includes(tail));
			assertTail(app.screen());
		}
		app.send(esc);
		await app.wait(tail);
		await app.command("/namespace use app-common");
		await app.wait(":app-common");
		await pageUntil(
			pageUp,
			"startup hint with a different live namespace",
			view => view.includes(banner) && hint.test(view),
		);
		assert(app.screen().includes(":app-common"));
		app.send(esc);
		await app.command("/namespace use default");
		await app.wait(status);
		assertTail(app.screen());
		assert.deepEqual(fixture.failures, []);
		console.log("PASS startup history, scrolling, namespace changes and tool disclosure");
	} catch (cause) {
		throw new Error(
			`Startup transcript replay failed: ${cause instanceof Error ? cause.message : String(cause)}\n${app.screen()}`,
			{ cause },
		);
	} finally {
		await app.close();
	}

	await Bun.write(config, (await Bun.file(config).text()).replace("startup:\n", "startup:\n  quiet: true\n"));
	const quiet = terminalSession(profile, flags);
	try {
		await quiet.ready();
		await quiet.wait(status);
		assertTail(quiet.screen());
		assert(!quiet.screen().includes(family));
		console.log("PASS quiet startup");
	} finally {
		await quiet.close();
	}
	receipts.push({ name: "startup transcript replay", reads: fixture.requests.length, writes: 0 });
}

async function runScenarios(fixture: Fixture, profile: Profile, loginProfilesDir: string) {
	let app = terminalSession(profile, []);
	const { options, requests, objects, server } = fixture;
	const captureView = async (name: string, columns: number, rows: number) => {
		if (!captureOverview || !capture) return;
		const colours =
			variant.theme === "light"
				? { foreground: "#242830", background: "#f6f7f9" }
				: { foreground: "#e1e5ea", background: "#171b20" };
		await capture.writeTerminalCapture(output, name, app.ansi().split("\n"), { columns, rows }, colours, {
			kind: "actual-terminal-viewport",
			synthetic: true,
			theme: variant.theme,
			checkoutRevision,
		});
	};
	const modelFlags = ["--model-family", "litellm/openai"];
	const openSession = (flags: string[], resume?: string[], useSessionDir = true) =>
		terminalSession(profile, [...modelFlags, ...flags], resume, useSessionDir);
	const writeRequests = (after: number) => requests.slice(after).filter(request => request.method !== "GET");
	const routeRequests = (after: number, route: Route, path = NAMESPACE_PATH) =>
		requests
			.slice(after)
			.filter(request => request.method === "GET" && request.route === route && request.path === path);
	const picker = async (...choices: string[]) => {
		const labels = ["Operating tenant", ...choices];
		await app.wait("tenant rows in picker order", view => {
			const body = view.slice(view.indexOf("Search managed tenants:"));
			const positions = labels.map(label => body.indexOf(label));
			return (
				view.includes("Search managed tenants:") &&
				positions.every((position, i) => position >= 0 && (!i || position > positions[i - 1]))
			);
		});
	};
	const closePicker = (label: string) => app.wait(`closed ${label}`, view => !viewportContains(view, label));
	const namespaceRow = (name: string) =>
		app.wait(`${name} namespace row`, view =>
			view
				.split("\n")
				.some(line => /^[│|]\s*(?:[❯>]\s+)?(.*?)\s*[│|]\s*$/.exec(line.trimStart())?.[1]?.split(" · ")[0] === name),
		);
	const list = async (route: Route, expected: string, credential = "delegated") => {
		const after = requests.length;
		await app.command("/namespace list");
		await waitFor(
			() => routeRequests(after, route).some(r => r.credential === credential),
			`${route} inventory request`,
		);
		const headingPrefix = "Namespace inventory · tenant ";
		const tenant = route === "operating" ? "127" : route;
		await app.wait(`${headingPrefix}${tenant} lists ${expected}`, view => {
			const [heading = "", ...rows] = view.slice(view.lastIndexOf(headingPrefix)).split("\n");
			return heading.trim() === headingPrefix + tenant && rows.some(row => row.trim().split(" · ")[0] === expected);
		});
	};
	const journal = (route: Route, name: string, profileId = profileIds.delegated, origin = server.url.origin) =>
		waitFor(
			async () =>
				(await journals(profile.root)).find(
					({ header, state }) =>
						header.loginBinding?.profileId === profileId &&
						header.loginBinding.origin === origin &&
						(route === "operating"
							? header.loginBinding.tenant.kind === "operating"
							: header.loginBinding.tenant.kind === "managed" &&
								header.loginBinding.tenant.tenantId === `${route}-id`) &&
						state?.namespace === name &&
						(route === "operating" || state.managedRoute === route),
				),
			`${route} journal at ${name}`,
		);
	const overviewRequests = (after: number, route: Route) => routeRequests(after, route, TENANT_SETTINGS_PATH);
	const overview = async (after: number, route: Route, credential = "delegated") => {
		await waitFor(() => overviewRequests(after, route).length === 1, `${route} overview GET`);
		assert.equal(overviewRequests(after, route)[0]?.credential, credential);
		await waitFor(
			() => routeRequests(after, route, publicIpPath).some(request => request.reportFields === "get_spec"),
			`${route} Administration Public IP Addresses projection`,
		);
	};
	const applyProfile = (id = profileIds.delegated) => app.command(`/login activate ${id}`);
	const switchTenant = async (selector: string, route: Route, name?: string) => {
		const after = requests.length;
		await app.command(`/tenant ${selector}`);
		await overview(after, route);
		await waitFor(() => routeRequests(after, route).length, `${route} verification`);
		if (name) await app.wait(`:${name}`);
	};
	const review = async (verb: string, command: string, confirm = true, beforeConfirm?: () => void) => {
		const after = requests.length;
		await app.command(`/namespace ${command}`);
		await app.wait(`Review ${verb} namespace`);
		assert.equal(writeRequests(after).length, 0, "No API write while review is open");
		beforeConfirm?.();
		if (confirm) app.send(down, enter);
		else app.send(enter);
		return after;
	};
	const assertWrite = (after: number, method: string, route: Route, path: string) =>
		assert.deepEqual(
			writeRequests(after).map(request => [request.method, request.route, request.path, request.credential]),
			[[method, route, path, "delegated"]],
		);
	const selectNamespace = async (name: string) => {
		await app.command(`/namespace use ${name}`);
		await app.wait(`:${name}`);
	};
	const checkLoadBalancerScope = async (route: Route, namespace: string) => {
		for (const kind of ["http_loadbalancer", "tcp_loadbalancer"]) {
			const after = requests.length;
			await app.command(`/get ${kind} -o table`);
			const request = await waitFor(
				() => requests.slice(after).find(request => request.path.endsWith(`/${kind}s`)),
				`${kind} request`,
			);
			assert.equal(request.method, "GET");
			assert.equal(request.route, route);
			assert.equal(request.destination, server.url.origin);
			assert.equal(request.credential, "delegated");
			assert.equal(request.path, `/api/config/namespaces/${namespace}/${kind}s`);
			await app.wait(`namespace selection ${namespace} · 0 returned`);
			assert.equal(
				requests.slice(after).filter(entry => entry.path.endsWith(`/${kind}s`)).length,
				1,
				`One submission produces one ${kind} request`,
			);
			app.send(esc);
			await closePicker("· 0 returned");
		}
	};
	const checkNamespace = async (namespace: string) => {
		await app.wait(`alpha:${namespace} `);
		const entries = await journals(profile.root);
		const active = entries.filter(
			({ header }) =>
				header.loginBinding?.tenant.kind === "managed" && header.loginBinding.tenant.tenantId === "alpha-id",
		);
		assert.equal(active.length, 1);
		assert.equal(active[0].state?.namespace, namespace);
		await checkLoadBalancerScope("alpha", namespace);
	};
	const replay = async (...flags: string[]) => {
		await app.close();
		app = openSession(flags);
		await app.ready();
	};
	const editProfile = async (id: string, token: string, origin?: string) => {
		await app.command(`/login edit ${id}`);
		await app.wait("Operating tenant API URL");
		if (origin) app.send("\x15", origin);
		app.send(enter);
		await app.wait("API token");
		const generation = app.generation();
		app.send(token, enter);
		return generation;
	};
	let wizardProfileId: string;

	const scenarios: [string, () => Promise<void>][] = [
		[
			"cold start without model or applied profile",
			async () => {
				await app.wait("Add Model Provider");
				app.send(esc);
				await app.wait(
					"composer after dismissing model setup",
					view => view.includes("idle") && !view.includes("Add Model Provider"),
				);
				await app.command("/login");
				await app.wait(loginPickerLabel);
				app.send(esc);
				await closePicker(loginPickerLabel);
				assert(!app.screen().includes("Tenant Overview"));
				assert.equal(requests.length, 0);
				options.familyCatalog = true;
				await configureLiteLLM(fixture, profile);
				await replay();
			},
		],
		[
			"bare context opens base profile and selects operating",
			async () => {
				await app.command("/login");
				await app.wait(loginPickerLabel);
				app.send(enter);
				await picker("alpha", "bravo");
				assert.equal(
					requests.some(request => request.path === NAMESPACE_PATH),
					false,
					"Picker waits before verification",
				);
				const after = requests.length;
				app.send(enter);
				await app.wait("127:default");
				await overview(after, "operating");
				if (captureOverview) {
					await app.wait(
						"settled direct overview",
						frame =>
							[
								"Tenant Overview",
								"Tenant ID",
								"Network & storage",
								"Tenant Policies",
								"User Session Expiration",
								"Brute Force Detection",
								"Password Policy",
								"Public IP Addresses",
								"fixture-ip",
								"Minimum length",
							].every(label => frame.includes(label)) && !frame.includes("Loading"),
					);
					const frame = app.screen();
					assert(frame.includes("Credentials Expiry Policy"));
					assert(/Auto-delete after expiry +Never/.test(frame));
					assert(/Display name +Operating demo/.test(frame));
					assert(!frame.includes("Older operating name"));
					assert(/Absolute timeout +24 hours/.test(frame));
					assert(/Idle timeout +2 hours/.test(frame));
					assert(/Max login failures +0/.test(frame));
					assert(/Min\. lowercase \/ uppercase +1 \/ 1/.test(frame));
					assert(/Min\. digits \/ symbols +1 \/ 1/.test(frame));
					assert(/Username as password +Disallowed/.test(frame));
					assert(/Kubeconfig max \(days\) +0/.test(frame));
					if (columns >= 96)
						assert(
							app
								.screen()
								.split("\n")
								.some(line => /Network & storage +Tenant Policies/.test(line)),
						);
					await captureView("tenant-overview-wide", columns, rows);
				}
				await list("operating", "operating-only");
				await selectNamespace("operating-only");
				await journal("operating", "operating-only");
			},
		],
		[
			"tenant picker selects managed alpha and guided namespace is journaled",
			async () => {
				await app.command("/tenant");
				await picker("alpha", "bravo");
				app.send(down);
				await app.wait("Full name: alpha-id");
				const after = requests.length;
				app.send(enter);
				await app.wait("alpha:default");
				await overview(after, "alpha");
				await list("alpha", "alpha-only");
				await app.command("/namespace");
				await app.wait("Search namespaces:");
				app.send("alpha-only");
				await app.wait("Search namespaces: alpha-only");
				await namespaceRow("alpha-only");
				app.send(enter);
				await app.wait("alpha:alpha-only");
				await journal("alpha", "alpha-only");
			},
		],
		[
			"console names in both pickers open the same journal and route the next load-balancer reads",
			async () => {
				const alpha = await journal("alpha", "alpha-only");
				const workspace = alpha.header.cwd;
				assert.equal(basename(workspace), "alpha-id");
				assert.equal(workspace, join(alpha.header.loginBinding!.projectRoot, "tenants", "alpha-id"));
				await Bun.write(join(workspace, ".xcsh-uat-marker"), "alpha workspace");
				const replayPicker = async (command: "/login" | "/tenant", query: string) => {
					await switchTenant("--operating", "operating", "operating-only");
					await app.command(command);
					if (command === "/login") {
						await app.wait(loginPickerLabel);
						app.send(enter);
					}
					await picker("alpha", "bravo");
					const after = requests.length;
					app.send(query);
					await waitFor(
						() => requests.slice(after).some(r => r.path === MANAGED_TENANTS_PATH && r.search === query),
						`managed tenant search for ${query}`,
					);
					await app.wait("filtered alpha", view => {
						const body = view.slice(view.indexOf("Search managed tenants:"));
						return (
							body.includes("Operating tenant") &&
							body.split("\n").some(line => /^[│|]\s*alpha\s*[│|]\s*$/.test(line.trim())) &&
							!body.includes("bravo")
						);
					});
					assert(!app.screen().includes("Full name: alpha-id"));
					app.send(down);
					await app.wait("Full name: alpha-id");
					app.send(enter);
					await app.wait("alpha:alpha-only");
					const restored = await journal("alpha", "alpha-only");
					assert.equal(restored.header.id, alpha.header.id);
					assert.equal(restored.header.cwd, workspace);
					assert.equal(await readFile(join(restored.header.cwd, ".xcsh-uat-marker"), "utf8"), "alpha workspace");
					await checkLoadBalancerScope("alpha", "alpha-only");
				};
				await replayPicker("/login", "alp");
				await replayPicker("/tenant", "alpha-id");
			},
		],
		[
			"inline namespace autocomplete Enter uses the full selected name",
			async () => {
				app.send("/namespace app-co");
				await app.wait("app-common completion", view => /[❯>] app-common +Namespace/.test(view));
				app.send(enter);
				await app.wait("Search namespaces: app-co");
				await namespaceRow("app-common");
				assert.equal((await journal("alpha", "alpha-only")).state?.namespace, "alpha-only");
				app.send(enter);
				await app.wait("alpha:app-common");
				await journal("alpha", "app-common");
				await checkNamespace("app-common");
				await selectNamespace("alpha-only");
			},
		],
		[
			"namespace Enter selects a full match and keeps scope through loading, refresh and cancellation",
			async () => {
				const inventory = Promise.withResolvers<void>();
				options.inventoryGate = inventory.promise;
				try {
					await app.command("/namespace");
					await app.wait("Loading namespaces");
					app.send(enter, "absent");
					await app.wait("Search namespaces: absent");
				} finally {
					options.inventoryGate = undefined;
					inventory.resolve();
				}
				await app.wait("Refresh namespaces");
				app.send(enter);
				await app.wait("No matching namespaces");
				const after = requests.length;
				app.send(tab, enter);
				await waitFor(() => routeRequests(after, "alpha").length, "explicit refresh request");
				await app.wait("Search namespaces: absent");
				await app.wait("No matching namespaces");
				app.send(esc, "west");
				await namespaceRow("west-internal");
				const selectedWest = (view: string) => /[❯>] west-internal\s*[│|]/.test(view);
				app.send(down);
				await app.wait("highlight west-internal", selectedWest);
				app.send(tab);
				await app.wait("Tab enters actions", view => /[❯>] Refresh namespaces/.test(view));
				app.send(shiftTab);
				await app.wait("Shift+Tab returns to west-internal", selectedWest);
				app.send(tab, down, enter);
				await app.wait("Enter exact namespace name");
				app.send(esc);
				await app.wait(
					"namespace query and action restored",
					view => view.includes("Search namespaces: west") && /[❯>] Enter exact name/.test(view),
				);
				app.send(shiftTab);
				await app.wait("Tab returns to west-internal", selectedWest);
				app.send(enter);
				await journal("alpha", "west-internal");
				await checkNamespace("west-internal");

				await app.command("/namespace use app-");
				await app.wait("Search namespaces: app-");
				app.send(esc, esc);
				await closePicker("Search namespaces:");
				await checkNamespace("west-internal");
				await selectNamespace("alpha-only");
			},
		],
		[
			"namespace manual entry and stale rows require exact tenant readback",
			async () => {
				const after = requests.length;
				options.inventory = "partial";
				try {
					await app.command("/namespace");
					await app.wait("Namespace inventory is unavailable");
					app.send(tab);
					await app.wait("focused namespace actions", view => /[❯>] Refresh namespaces/.test(view));
					app.send(down);
					await app.wait("focused manual namespace action", view => /[❯>] Enter exact name/.test(view));
					app.send(enter);
					await app.wait("Enter exact namespace name");
					app.send("app-common", enter);
					await journal("alpha", "app-common");
					assert.equal(routeRequests(after, "alpha", `${NAMESPACE_PATH}/app-common`).length, 1);
					await checkNamespace("app-common");
					options.deniedNamespace = "east";
					await app.command("/namespace use east");
					await app.wait("Could not verify namespace east");
					await checkNamespace("app-common");
				} finally {
					options.inventory = "normal";
					options.deniedNamespace = undefined;
				}
				await app.command("/namespace");
				await app.wait("Search namespaces:");
				app.send("east");
				await namespaceRow("east");
				const alpha = objects.get("alpha")!;
				const deleted = alpha.get("east")!;
				alpha.delete("east");
				try {
					app.send(enter);
					await app.wait("Namespace east was not found");
					app.send(esc, esc);
					await closePicker("Search namespaces:");
					await checkNamespace("app-common");
				} finally {
					alpha.set("east", deleted);
				}
				await selectNamespace("alpha-only");
			},
		],
		[
			"base row reapply while managed waits and Escape retains managed journal",
			async () => {
				const before = await journal("alpha", "alpha-only");
				await app.command("/login activate");
				await app.wait(loginPickerLabel);
				const after = requests.length;
				const baseSelected = (view: string) => view.includes("Enter: use profile");
				for (let move = 0; move < 3 && !baseSelected(app.screen()); move++) {
					const frame = app.screen();
					app.send(up);
					await app.wait("profile selection moved", view => view !== frame);
				}
				await app.wait("base saved-profile row", baseSelected);
				app.send(enter);
				await picker("alpha", "bravo");
				assert.equal(routeRequests(after, "operating").length, 0);
				assert.equal(routeRequests(after, "bravo").length, 0);
				app.send(esc);
				await app.wait(loginPickerLabel);
				app.send(esc);
				await closePicker(loginPickerLabel);
				await app.wait("alpha:alpha-only");
				await list("alpha", "alpha-only");
				assert.equal((await journal("alpha", "alpha-only")).header.id, before.header.id);
			},
		],
		[
			"typed fresh apply returns to the operating journal and Tab pins alpha",
			async () => {
				const before = await journal("operating", "operating-only");
				await applyProfile();
				await picker("alpha", "bravo");
				app.send(enter);
				await app.wait(":operating-only");
				await list("operating", "operating-only");
				assert.equal((await journal("operating", "operating-only")).header.id, before.header.id);
				app.send("/tenant al");
				await app.wait("alpha pinned suggestion", view => /[❯>] alpha +alpha-id/.test(view));
				app.send("\t");
				await app.wait("/tenant alpha@alpha-id");
				app.send(enter);
				await app.wait("alpha:alpha-only");
			},
		],
		[
			"same scope verifies without switching and failed handoff leaves alpha active",
			async () => {
				const before = await journal("alpha", "alpha-only");
				const sameTenant = requests.length;
				await app.command("/tenant alpha@alpha-id");
				await app.wait("Already using this tenant.");
				assert.equal(overviewRequests(sameTenant, "alpha").length, 0);
				await switchTenant("--operating", "operating", "operating-only");
				await switchTenant("alpha", "alpha", "alpha-only");
				options.mismatchedRoute = "bravo";
				await app.command("/tenant");
				await picker("alpha", "bravo");
				app.send(down, down, enter);
				await app.wait("Managed tenant unavailable");
				app.send(esc);
				await closePicker("Managed tenant unavailable");
				options.mismatchedRoute = undefined;
				await list("alpha", "alpha-only");
				assert.equal((await journal("alpha", "alpha-only")).header.id, before.header.id);
			},
		],
		[
			"discovery errors are retryable and search and pagination keep operating first",
			async () => {
				options.discovery = "malformed";
				await app.command("/tenant");
				await app.wait("invalid response");
				await closePicker("Search managed tenants:");
				options.discovery = "empty-first-page";
				const firstPage = requests.length;
				await app.command("/tenant");
				await picker("alpha", "bravo");
				assert(
					requests
						.slice(firstPage)
						.some(request => request.path === MANAGED_TENANTS_PATH && request.cursor === "second"),
				);
				app.send(esc);
				await closePicker("Search managed tenants:");
				options.discovery = "paged";
				await app.command("/tenant");
				await picker("alpha", "Next page");
				app.send(tab, enter);
				await picker("bravo", "Previous page");
				assert(requests.some(request => request.path === MANAGED_TENANTS_PATH && request.cursor === "second"));
				app.send("zz");
				await app.wait("No matching managed tenants.");
				await picker();
				app.send(esc);
				await picker("alpha", "Next page");
				app.send(esc);
				await closePicker("Search managed tenants:");
				await app.wait("alpha:alpha-only");
				options.discovery = "normal";
			},
		],
		[
			"namespace Tab, verb collision and protected delete are scope-qualified",
			async () => {
				for (const prefix of ["", "use ", "get ", "update ", "delete "]) {
					app.send(`/namespace ${prefix}alpha-o`);
					await app.wait("alpha-only completion", view => /[❯>] alpha-only +Namespace/.test(view));
					app.send("\t");
					await app.wait(`/namespace ${prefix}alpha-only`);
					app.send("\x15");
				}
				app.send("/namespace delete def", "\t");
				await app.wait(
					"/namespace delete def",
					view => view.includes("/namespace delete def") && !view.includes("/namespace delete default"),
				);
				app.send("\x15");
				await selectNamespace("list");
				await journal("alpha", "list");
				const after = requests.length;
				await app.command("/namespace delete default");
				await app.wait("is a built-in namespace and cannot be created or deleted");
				assert.equal(writeRequests(after).length, 0);
			},
		],
		[
			"partial, malformed and denied inventory keep selection and offer retry",
			async () => {
				for (const mode of ["partial", "malformed", "denied"] as const) {
					options.inventory = mode;
					await app.command("/namespace");
					await app.wait("Namespace inventory is unavailable");
					await app.wait("Current: list");
					app.send(esc);
					await closePicker("Search namespaces:");
				}
				options.inventory = "normal";
				await list("alpha", "alpha-only");
			},
		],
		[
			"create, use, list and get prove one write and fresh readback",
			async () => {
				const after = await review("create", 'create uat-crud --description "initial description"');
				await app.wait("Use namespace");
				assertWrite(after, "POST", "alpha", NAMESPACE_PATH);
				assert(routeRequests(after, "alpha", `${NAMESPACE_PATH}/uat-crud`).length >= 3);
				app.send(down, enter);
				await app.wait("alpha:uat-crud");
				await journal("alpha", "uat-crud");
				await list("alpha", "uat-crud");
				await app.command("/namespace get uat-crud");
				await app.wait('"description": "initial description"');
				const duplicate = requests.length;
				await app.command("/namespace create uat-crud");
				await app.wait("Namespace uat-crud already exists. No create request was sent.");
				assert.equal(writeRequests(duplicate).length, 0);
			},
		],
		[
			"update and clear preserve selection and writable object fields",
			async () => {
				for (const description of ["replacement", ""]) {
					const after = await review("update", `update uat-crud --description "${description}"`);
					await waitFor(
						() => objects.get("alpha")?.get("uat-crud")?.metadata.description === description,
						"new description",
					);
					await closePicker("Review update namespace");
					await app.wait("Namespace uat-crud updated and verified.");
					assertWrite(after, "PUT", "alpha", `${NAMESPACE_PATH}/uat-crud`);
					assert.equal(objects.get("alpha")?.get("uat-crud")?.metadata.description, description);
					await app.wait("alpha:uat-crud");
				}
			},
		],
		[
			"preflight denial prevents a write and denied acknowledgement stays unresolved",
			async () => {
				const before = requests.length;
				options.inventory = "denied";
				await app.command('/namespace update uat-crud --description "denied"');
				await app.wait("Namespace inventory is unavailable (HTTP 403).");
				assert.equal(writeRequests(before).length, 0);
				options.inventory = "normal";
				options.write = "denied";
				const after = await review("update", 'update uat-crud --description "denied"');
				await app.wait("Write returned HTTP 403");
				await app.wait("Close unresolved result");
				assertWrite(after, "PUT", "alpha", `${NAMESPACE_PATH}/uat-crud`);
				assert.equal(objects.get("alpha")?.get("uat-crud")?.metadata.description, "");
				app.send(esc);
				await closePicker("Close unresolved result");
				options.write = "normal";
				await app.wait("alpha:uat-crud");
			},
		],
		[
			"bravo and alpha retain their own namespaces and journals",
			async () => {
				const alpha = await journal("alpha", "uat-crud");
				await switchTenant("bravo", "bravo", "default");
				await list("bravo", "bravo-only");
				app.send("/namespace use alpha-o", "\t");
				await app.wait(
					"/namespace use alpha-o",
					view => view.includes("/namespace use alpha-o") && !view.includes("/namespace use alpha-only"),
				);
				app.send("\x15");
				await selectNamespace("bravo-only");
				const bravo = await journal("bravo", "bravo-only");
				assert.notEqual(alpha.header.id, bravo.header.id);
				await switchTenant("alpha", "alpha", "uat-crud");

				const detail = Promise.withResolvers<void>();
				options.detailGate = { name: "east", wait: detail.promise };
				try {
					await app.command("/namespace");
					await app.wait("Search namespaces:");
					app.send("east");
					await namespaceRow("east");
					const after = requests.length;
					app.send(enter);
					await waitFor(
						() => routeRequests(after, "alpha", `${NAMESPACE_PATH}/east`).length,
						"exact verification in flight",
					);
					await switchTenant("bravo", "bravo", "bravo-only");
				} finally {
					options.detailGate = undefined;
					detail.resolve();
				}
				await checkLoadBalancerScope("bravo", "bravo-only");
				assert.equal((await journal("bravo", "bravo-only")).state?.id, bravo.state?.id);
				await switchTenant("alpha", "alpha", "uat-crud");
				assert.equal((await journal("alpha", "uat-crud")).header.id, alpha.header.id);
				await checkNamespace("uat-crud");
			},
		],
		[
			"cancelled review writes nothing; delayed delete resets and persists default",
			async () => {
				const cancelled = await review("delete", "delete uat-crud", false);
				await closePicker("Review delete namespace");
				assert.equal(writeRequests(cancelled).length, 0);
				options.write = "delayed";
				const before = await journal("alpha", "uat-crud");
				const after = await review("delete", "delete uat-crud");
				await app.wait("Using default.");
				await app.wait("alpha:default");
				assertWrite(after, "POST", "alpha", `${NAMESPACE_PATH}/uat-crud/cascade_delete`);
				assert.equal(objects.get("alpha")?.has("uat-crud"), false);
				assert.equal((await journal("alpha", "default")).header.id, before.header.id);
				options.write = "normal";
				await switchTenant("bravo", "bravo", "bravo-only");
				await switchTenant("alpha", "alpha", "default");
			},
		],
		[
			"creation verifies delayed visibility and retains uncertain acknowledgement",
			async () => {
				for (const mode of ["delayed", "ambiguous"] as const) {
					const name = `uat-${mode}`;
					options.write = mode;
					const after = await review("create", `create ${name}`);
					if (mode === "ambiguous") {
						await app.wait("Unresolved create namespace");
						await app.wait("The create outcome is uncertain (HTTP 500).");
						app.send(esc);
						await closePicker("Unresolved create namespace");
						await app.command(`/namespace get ${name}`);
						await app.wait(`"name": "${name}"`);
					} else {
						await app.wait("Use namespace");
						app.send(enter);
						await closePicker("Use namespace");
					}
					assertWrite(after, "POST", "alpha", NAMESPACE_PATH);
					assert(objects.get("alpha")?.has(name));
					await app.wait("alpha:default");
					options.write = "normal";
					const deletion = await review("delete", `delete ${name}`);
					await app.wait(`Namespace ${name} deleted and verified.`);
					assertWrite(deletion, "POST", "alpha", `${NAMESPACE_PATH}/${name}/cascade_delete`);
					await app.wait("alpha:default");
				}
			},
		],
		[
			"bare launch starts a new journal while CLI resume and tenant switches reopen saved journals",
			async () => {
				await selectNamespace("west");
				const old = await journal("alpha", "west");
				const bravo = await journal("bravo", "bravo-only");
				const alphaMarker = "FIXTURE_ALPHA_OLD_TRANSCRIPT";
				const bravoMarker = "FIXTURE_BRAVO_OLD_TRANSCRIPT";
				await app.close();
				await appendTranscriptMarker(profile.root, old, alphaMarker);
				await appendTranscriptMarker(profile.root, bravo, bravoMarker);
				const after = requests.length;
				app = openSession([], undefined, false);
				await app.ready();
				await app.wait("alpha:default");
				assert(!app.screen().includes(alphaMarker));
				assert(!app.screen().includes(bravoMarker));
				await list("alpha", "alpha-only");
				await selectNamespace("east");
				const fresh = await journal("alpha", "east");
				assert.notEqual(fresh.header.id, old.header.id);
				assert.equal((await journal("alpha", "west")).header.id, old.header.id);
				assert(routeRequests(after, "alpha").length >= 2);

				await app.close();
				await appendFile(join(profile.agentDir, "config.yml"), "\nautoResume: true\n");
				app = openSession([], undefined, false);
				await app.wait("alpha:east");
				await selectNamespace("shared");
				assert.equal((await journal("alpha", "shared")).header.id, fresh.header.id);
				await selectNamespace("east");

				await app.close();
				app = openSession([], []);
				await app.wait("Resume a previous session");
				app.send(old.header.id);
				await app.wait(`Search: ${old.header.id}`);
				app.send(enter);
				await app.wait("alpha:west");
				await app.wait(alphaMarker);
				assert(!app.screen().includes(bravoMarker));
				await checkLoadBalancerScope("alpha", "west");
				await selectNamespace("west-internal");
				assert.equal((await journal("alpha", "west-internal")).header.id, old.header.id);

				// Tenant switches open the fresh overview below the resumed transcript.
				await switchTenant("bravo", "bravo", "bravo-only");
				await app.wait("Tenant Overview · bravo");
				app.send(pageUp);
				await app.wait(bravoMarker);
				assert(!app.screen().includes(alphaMarker));
				assert.equal((await journal("bravo", "bravo-only")).header.id, bravo.header.id);
				await checkLoadBalancerScope("bravo", "bravo-only");

				await switchTenant("alpha", "alpha", "west-internal");
				await app.wait("Tenant Overview · alpha");
				app.send(pageUp);
				await app.wait(alphaMarker);
				assert(!app.screen().includes(bravoMarker));
				assert.equal((await journal("alpha", "west-internal")).header.id, old.header.id);
				await checkLoadBalancerScope("alpha", "west-internal");
				await selectNamespace("default");
				assert.equal((await journal("alpha", "default")).header.id, old.header.id);

				await app.close();
				const freshMarker = "FIXTURE_ALPHA_FRESH_TRANSCRIPT";
				await appendTranscriptMarker(profile.root, fresh, freshMarker);
				app = openSession([], [join(profile.root, fresh.file)]);
				await app.wait("alpha:east");
				await app.wait(freshMarker);
				assert(!app.screen().includes(alphaMarker));
				await selectNamespace("app-common");
				assert.equal((await journal("alpha", "app-common")).header.id, fresh.header.id);
				await switchTenant("bravo", "bravo", "bravo-only");
				await switchTenant("alpha", "alpha", "app-common");
				await selectNamespace("default");

				await app.close();
				app = openSession([], ["--all"]);
				await app.wait("Resume a previous session");
				app.send(old.header.id);
				await app.wait(`Search: ${old.header.id}`);
				app.send(enter);
				await app.wait(alphaMarker);
				await app.wait("alpha:default");
			},
		],
		[
			"editor handoff verifies its destination and routes the next request there",
			async () => {
				const prior = await journal("bravo", "bravo-only");
				assert(prior.header.loginBinding && prior.state);
				profile.env[LOGIN_HANDOFF_ENV] = serializeLoginHandoff({
					selection: {
						...prior.header.loginBinding,
						namespace: prior.state.namespace,
					},
					suppressInherited: true,
				});
				const after = requests.length;
				try {
					await replay();
				} finally {
					delete profile.env[LOGIN_HANDOFF_ENV];
				}
				await app.wait("bravo:bravo-only");
				await list("bravo", "bravo-only");
				assert(routeRequests(after, "bravo").length >= 2);
				assert.equal((await journal("bravo", "bravo-only")).header.id, prior.header.id);
				await switchTenant("alpha", "alpha", "default");
			},
		],
		[
			"tenant resume starts a new journal and restores an earlier journal within alpha",
			async () => {
				await selectNamespace("west");
				const alpha = await journal("alpha", "default");
				await app.command("/resume");
				await app.wait("Resume tenant session");
				await app.wait(alpha.header.id);
				const initial = app.generation();
				app.send(enter);
				await app.ready(initial);
				await app.wait("alpha:default");
				await list("alpha", "alpha-only");
				await selectNamespace("list");
				const newer = await journal("alpha", "list");
				assert.notEqual(newer.header.id, alpha.header.id);

				await app.command("/resume");
				await app.wait("Resume tenant session");
				await app.wait(alpha.header.id);
				const rows = app.screen().split("\n");
				const moves =
					rows.findIndex(row => row.includes(alpha.header.id)) -
					rows.findIndex(row => row.includes("New session"));
				assert(moves > 0);
				const after = requests.length;
				const recent = app.generation();
				app.send(...Array<string>(moves).fill(down), enter);
				await app.ready(recent);
				await app.wait("alpha:default");
				await waitFor(() => routeRequests(after, "alpha").length, "restored alpha request");
				assert.equal((await journal("alpha", "default")).header.id, alpha.header.id);
				assert.equal(overviewRequests(after, "alpha").length, 0);
			},
		],
		[
			"empty discovery and Support-only activation apply operating and suppress tenant switching",
			async () => {
				options.discovery = "empty";
				const after = requests.length;
				await applyProfile();
				await app.wait(":operating-only");
				await overview(after, "operating");
				await list("operating", "operating-only");
				options.discovery = "normal";
				await Bun.write(
					join(loginProfilesDir, `${profileIds.plain}.json`),
					JSON.stringify(savedProfile("plain", server.url.origin)),
				);
				await applyProfile(profileIds.plain);
				await app.wait("127:default");
				await list("operating", "operating-only", "plain");
				const plainAfter = requests.length;
				await app.command("/tenant");
				await app.wait("Delegated Access Standard is inactive");
				await closePicker("Search managed tenants:");
				assert(!requests.slice(plainAfter).some(request => request.path === MANAGED_TENANTS_PATH));
				await app.command("/login activate 127");
				await app.wait("Ambiguous login profile.");
			},
		],
		[
			"wizard cancellation preserves outgoing scope and a saved profile can be applied later",
			async () => {
				const before = await readdir(loginProfilesDir);
				await app.command("/login create");
				await app.wait("Operating tenant API URL");
				app.send(esc);
				await closePicker("Operating tenant API URL");
				assert.deepEqual(await readdir(loginProfilesDir), before);
				await app.command("/login create");
				await app.wait("Operating tenant API URL");
				app.send(server.url.origin, enter);
				await app.wait("API token");
				app.send(credentials.wizard, enter);
				await picker("alpha", "bravo");
				assert.equal((await readdir(loginProfilesDir)).length, before.length + 1);
				app.send(esc);
				await closePicker("Search managed tenants:");
				await list("operating", "operating-only", "plain");
				const saved = (await readdir(loginProfilesDir)).filter(file => !before.includes(file));
				assert.equal(saved.length, 1);
				wizardProfileId = saved[0].slice(0, -".json".length);
				await app.command(`/login activate ${wizardProfileId}`);
				await picker("alpha", "bravo");
				app.send(down, enter);
				await app.wait("alpha:default");
				await list("alpha", "alpha-only", "wizard");
				await selectNamespace("alpha-only");
				await journal("alpha", "alpha-only", wizardProfileId);
				await app.command("/login -");
				await app.wait("127:default");
				await list("operating", "operating-only", "plain");
			},
		],
		[
			"profile reports, save-only edit, same-origin rotation and endpoint changes",
			async () => {
				const id = wizardProfileId;
				const file = join(loginProfilesDir, `${id}.json`);
				const before = await journal("alpha", "alpha-only", id);
				for (const [command, title, line] of [
					["show", "Profile details", `API URL: ${server.url.origin}`],
					["validate", "Profile validation", "Checked: Operating tenant namespace access"],
				]) {
					await app.command(`/login ${command} ${id}`);
					await app.wait(title);
					await app.wait(line);
					assert.equal(app.screen().match(/Selector: /g)?.length, 1);
					assert(!app.screen().includes(credentials.wizard));
					app.send(esc);
					await closePicker(title);
				}
				await editProfile(id, credentials.rotated);
				await closePicker("Edit profile");
				assert.equal((await Bun.file(file).json()).apiToken, credentials.rotated);
				await list("operating", "operating-only", "plain");

				await app.command(`/login activate ${id}`);
				await picker("alpha", "bravo");
				app.send(down, enter);
				await app.wait("alpha:alpha-only");
				const after = requests.length;
				const editing = await editProfile(id, credentials.wizard);
				await app.ready(editing);
				await waitFor(
					() => routeRequests(after, "alpha").some(r => r.credential === "wizard"),
					"same-origin key verification",
				);
				await closePicker("Edit profile");
				await list("alpha", "alpha-only", "wizard");
				assert.equal((await journal("alpha", "alpha-only", id)).header.id, before.header.id);

				const replacement = fixture.startEndpoint();
				try {
					await editProfile(id, credentials.rotated, replacement.url.origin);
					await picker("alpha", "bravo");
					assert.equal((await Bun.file(file).json()).apiUrl, replacement.url.origin);
					app.send(down, enter);
					await app.wait("alpha:default");
					const after = requests.length;
					await list("alpha", "alpha-only", "rotated");
					assert(routeRequests(after, "alpha").some(r => r.destination === replacement.url.origin));
					await selectNamespace("alpha-only");
					assert.notEqual(
						(await journal("alpha", "alpha-only", id, replacement.url.origin)).header.id,
						before.header.id,
					);
					await app.command(`/login delete ${id}`);
					await app.wait("Cannot delete the active profile.");
					await applyProfile(profileIds.plain);
					await app.wait("127:default");
				} finally {
					replacement.stop(true);
				}

				for (const confirm of [false, true]) {
					await app.command(`/login delete ${id}`);
					await app.wait("Review context change");
					app.send(...(confirm ? [down, enter] : [enter]));
					await closePicker("Review context change");
					assert.equal(await Bun.file(file).exists(), !confirm);
				}
				await list("operating", "operating-only", "plain");
			},
		],
		[
			"explicit startup selects operating and namespace hints follow verified inventory",
			async () => {
				const after = requests.length;
				await replay("--login-profile", profileIds.delegated);
				await app.wait("127:default");
				assert.equal(overviewRequests(after, "operating").length, 0);
				assert.equal(
					requests.slice(after).some(request => request.route !== "operating"),
					false,
				);
				await selectNamespace("default");
				await app.wait("Choose an application namespace");
				for (const type of ["builtins", "empty"] as const) {
					options.inventory = type;
					await app.command("/namespace list");
					await app.wait(
						"namespace creation guidance",
						view =>
							viewportContains(view, "Create an application namespace if your key has permission") ||
							(view.includes("Create if permitted") && view.includes("/namespace create NAME")),
					);
					await app.wait(type === "builtins" ? "shared" : "0 namespaces visible to the active connection");
				}
				options.inventory = "partial";
				await app.command("/namespace list");
				await app.wait("Namespace inventory unavailable. Open the picker to retry.");
				options.inventory = "normal";
				await list("operating", "operating-only");
				await selectNamespace("operating-only");
				await closePicker("Choose an application namespace");
			},
		],
		[
			"environment credentials need a profile and ephemeral application writes no journal",
			async () => {
				const before = await journals(profile.root);
				const after = requests.length;
				profile.env.XCSH_API_URL = server.url.origin;
				profile.env.XCSH_API_TOKEN = credentials.plain;
				await replay("--no-session");
				await waitFor(
					() => routeRequests(after, "operating").some(request => request.credential === "plain"),
					"ambient credential startup validation",
				);
				const beforeUnboundCommand = requests.length;
				const beforeUnboundModel = fixture.modelRequests.length;
				await app.command("/namespace list");
				await app.wait(contextRequiredMessage);
				assert.deepEqual(requests.slice(beforeUnboundCommand), [], "Typed command made no XC requests");
				assert.equal(
					fixture.modelRequests.slice(beforeUnboundModel).filter(request => request.method === "POST").length,
					0,
					"Typed command made no inference request",
				);
				delete profile.env.XCSH_API_URL;
				delete profile.env.XCSH_API_TOKEN;
				await replay("--no-session");
				await applyProfile();
				await app.wait("127:default");
				await overview(after, "operating");
				await list("operating", "operating-only");
				const verification = requests.length;
				await selectNamespace("west-internal");
				assert(routeRequests(verification, "operating").length >= 1);
				assert.equal(
					requests
						.slice(after)
						.some(request => request.route !== "operating" || request.path === MANAGED_TENANTS_PATH),
					false,
				);
				assert.deepEqual(await journals(profile.root), before);
			},
		],
		[
			"tenant overview handles failures and repeats with mouse and keyboard at a narrow width",
			async () => {
				if (!app.resize) return;
				await replay("--login-profile", profileIds.delegated, "--tools", TENANT_OVERVIEW_TOOL);
				app.resize(44, 52);
				const view = () => app.screen();
				const click = (marker: string) => {
					const lines = view().split("\n");
					const row = lines.findIndex(line => line.includes(marker));
					assert(row >= 0, marker);
					const col = lines[row]!.indexOf(marker) + 1;
					app.send(`\x1b[<0;${col};${row + 1}M\x1b[<0;${col};${row + 1}m`);
				};
				const ready = (route: Route) =>
					app.wait(`Tenant ID for ${route}`, frame => new RegExp(`Tenant ID +${route}-id`).test(frame));
				let after = requests.length;
				await app.command("/tenant --operating");
				await app.wait("Already using this tenant.");
				assert.equal(overviewRequests(after, "operating").length, 0);

				options.sparseIdmPolicy = true;
				try {
					after = requests.length;
					await app.command("/tenant-overview");
					await overview(after, "operating");
					await app.wait("Legacy fixture name");
					const frame = view();
					assert(/Tenant Policies\s*\n\s*Password Policy/.test(frame));
					assert(/Min\. digits +0/.test(frame));
					assert(/Username as password +Allowed/.test(frame));
					assert(!frame.includes("User Session Expiration"));
					assert(!frame.includes("Brute Force Detection"));
					assert(!frame.includes("Min. symbols"));
					assert(!frame.includes("Minimum length"));
					await captureView("tenant-overview-sparse", 44, 52);
				} finally {
					options.sparseIdmPolicy = false;
				}

				after = requests.length;
				await app.command("/tenant");
				await picker("alpha", "bravo");
				app.send(esc);
				await closePicker("Search managed tenants:");
				assert.equal(overviewRequests(after, "operating").length, 0);

				const failed = requests.length;
				options.mismatchedRoute = "bravo";
				try {
					await app.command("/tenant bravo");
					await app.wait("Unable to verify the saved managed");
					assert.equal(overviewRequests(failed, "bravo").length, 0);
				} finally {
					options.mismatchedRoute = undefined;
				}

				const gate = Promise.withResolvers<void>();
				options.overviewGate = { route: "alpha", wait: gate.promise };
				try {
					await switchTenant("alpha", "alpha");
					await ready("alpha");
					await app.wait("denied tenant policies", frame => /Tenant Policies\s*\n\s*Access denied/.test(frame));
					await app.wait("Public IP Addresses");
					await app.wait("192.0.2.18");
					assert(/Login & credential limits\s*\n\s*Loading/.test(view()));
					after = requests.length;
					options.overviewMismatch = "bravo";
					await switchTenant("bravo", "bravo");
					await ready("bravo");
					await app.wait("unavailable login options", frame =>
						/Login & credential limits\s*\n\s*Unavailable/.test(frame),
					);
					await app.wait("Partial coverage.");
					await captureView("tenant-overview-partial", 44, 52);
					gate.resolve();
					assert(!view().includes("alpha demo company"));
					assert(!view().includes("different-tenant-id"));
					assert(!view().includes("fixture-ip"));
					await overview(after, "bravo");
				} finally {
					gate.resolve();
					options.overviewGate = undefined;
					options.overviewMismatch = undefined;
				}

				after = requests.length;
				await app.command("/tenant-overview");
				await overview(after, "bravo");
				await app.wait("bravo demo company");
				await app.wait("Virtual site: shared/fixture-site");
				assert(!view().includes("↗ shared/fixture-site"));
				assert.equal(view().split("Tenant Overview · bravo").length - 1, 1);
				assert(view().indexOf("Tenant ID") < view().indexOf("Network & storage"));
				assert(
					!view()
						.split("\n")
						.some(line => /Network & storage +Tenant Policies/.test(line)),
				);
				assert.equal(view().match(/Access denied/g)?.length, 1);
				assert(!view().includes("Display name"));
				assert(!view().includes("Default IPv6 VIP"));
				assert(!view().includes("IPv6 address"));
				assert(!view().includes("No custom logo"));
				assert(/Kubeconfig max \(days\) +0/.test(view()));
				assert(/Auto-delete after expiry +7 days/.test(view()));
				assert(/SCIM +Disabled/.test(view()));
				await captureView("tenant-overview-narrow", 44, 52);
				app.send(expandTool);
				await app.wait("Fixture IP JSON");
				assert(!view().includes("fixture-private-value"));
				await captureView("tenant-overview-row-json", 44, 52);
				app.send(expandTool);
				await app.wait("collapsed row", frame => !frame.includes("Fixture IP JSON"));
				click(variant.symbols === "ascii" ? "+ fixture-ip" : "▸ fixture-ip");
				await app.wait("Fixture IP JSON");
				click(variant.symbols === "ascii" ? "- fixture-ip" : "▾ fixture-ip");
				await app.wait("collapsed clicked row", frame => !frame.includes("Fixture IP JSON"));

				after = requests.length;
				const modelStart = fixture.modelRequests.length;
				const descriptionGate = Promise.withResolvers<void>();
				const referencesGate = Promise.withResolvers<void>();
				options.virtualSiteDescriptionGate = descriptionGate.promise;
				options.virtualSiteReferencesGate = referencesGate.promise;
				try {
					app.send("\x1b[108;4u", enter);
					await app.wait(
						"sidebar tables",
						frame => frame.includes("Looking up direct references") && frame.includes("shared/fixture-ip"),
					);
					const sidebar = view();
					assert(/(?:[┌+][─┬+-]+[┐+]) *\n[│|] site type +[│|] +REGIONAL_EDGE/.test(sidebar));
					assert(!/[│|] +Field +[│|] +Value\b/.test(sidebar));
					assert(!/[│|] +Type +[│|] +Configuration\b/.test(sidebar));
					assert(sidebar.includes("REGIONAL_EDGE"));
					assert(sidebar.includes("region in (demo |") && sidebar.includes("test)"));
					assert(sidebar.indexOf("Referenced by") < sidebar.indexOf("Metadata"));
					assert(sidebar.includes("shared/fixture-ip"));
					assert.equal(sidebar.split("shared/fixture-ip").length - 1, 1);
					assert(!sidebar.includes("fixture-reader"));
					assert(!sidebar.includes("fixture-private-value"));
					assert(
						sidebar
							.replace(/\s+/g, " ")
							.includes("This virtual site selects F5 regional edge locations using configured labels."),
					);
					const request = await waitFor(
						() => fixture.modelRequests.slice(modelStart).find(request => request.virtualSiteFacts),
						"fast virtual-site description request",
					);
					assert.equal(request.model, "gpt-6-luna");
					assert.deepEqual(request.virtualSiteFacts, {
						siteType: "REGIONAL_EDGE",
						regionalLocations: ["ves-io-toronto"],
						hasOtherSelectors: true,
					});
					referencesGate.resolve();
					await app.wait(
						"direct references",
						frame => frame.includes("shared/fixture-reader") && frame.includes("shared/fixture-pool"),
					);
					const references = view();
					assert(references.includes("Origin pool"));
					assert(references.includes("shared/app-policy"));
					assert(references.includes("shared/app-endpoint"));
					assert(!references.split("Referenced by", 2)[1]?.includes("ves-io-"));
					assert(!references.includes("XC returned an incomplete reference list."));
					assert(!references.includes("XC returned reference entries"));
					assert(!references.includes("Some references could not be verified."));
					assert.equal(references.split("shared/fixture-ip").length - 1, 1);
					assert(!references.includes("wrong-route"));
					assert.deepEqual(
						routeRequests(after, "bravo", virtualSitePath).map(request => request.responseFormat),
						[undefined, VIRTUAL_SITE_REFERENCES_FORMAT],
					);
					descriptionGate.resolve();
					await app.wait("generated site description", frame =>
						frame
							.replace(/\s+/g, " ")
							.includes("This virtual site selects F5 regional edge locations in Toronto."),
					);
					await captureView("tenant-overview-site-sidebar", 44, 52);
				} finally {
					descriptionGate.resolve();
					options.virtualSiteDescriptionGate = undefined;
					referencesGate.resolve();
					options.virtualSiteReferencesGate = undefined;
				}
				app.send("\x18w");
				await app.wait("Virtual site: shared/fixture-site");
				options.denyVirtualSiteReferences = true;
				try {
					after = requests.length;
					click("shared/fixture-site");
					await app.wait(
						"denied direct reference lookup",
						frame =>
							frame.includes("XC direct reference lookup") &&
							frame.includes("Access denied") &&
							frame.includes("shared/fixture-ip"),
					);
					assert(!view().includes("shared/fixture-pool"));
					assert.deepEqual(
						routeRequests(after, "bravo", virtualSitePath).map(request => request.responseFormat),
						[undefined, VIRTUAL_SITE_REFERENCES_FORMAT],
					);
				} finally {
					options.denyVirtualSiteReferences = false;
					app.send("\x18w");
				}
				await app.wait("Virtual site: shared/fixture-site");
				options.denyVirtualSite = true;
				try {
					after = requests.length;
					click("shared/fixture-site");
					await app.wait(
						"Access denied",
						frame => frame.includes("Access denied") && frame.includes("Virtual site shared/"),
					);
					assert.equal(routeRequests(after, "bravo", virtualSitePath).length, 1);
				} finally {
					options.denyVirtualSite = false;
					app.send("\x18w");
				}
				after = requests.length;
				await app.command("/tenant-overview virtual-site demo-app/example-site");
				await app.wait(
					"named virtual-site references",
					frame =>
						frame.includes("Virtual site demo-app/example-site") &&
						frame.includes("shared/fixture-pool") &&
						frame.includes("shared/fixture-reader") &&
						frame.includes("XC returned an incomplete reference list."),
				);
				assert.deepEqual(
					routeRequests(after, "bravo", namedVirtualSitePath).map(request => request.responseFormat),
					[undefined, VIRTUAL_SITE_REFERENCES_FORMAT],
				);
				await app.wait("locations in Toronto.");
				const postsBeforeLink = fixture.modelRequests.filter(request => request.method === "POST").length;
				after = requests.length;
				click("shared/fixture-reader");
				await app.wait("Domains: fixture-reader.example.com");
				assert(view().includes("/inventory get"));
				assert.equal(routeRequests(after, "bravo", referencedLoadBalancerPath).length, 1);
				assert.equal(routeRequests(after, "bravo", `${NAMESPACE_PATH}/shared`).length, 1);
				assert.equal(fixture.modelRequests.filter(request => request.method === "POST").length, postsBeforeLink);
				app.send("\x18w");

				after = requests.length;
				const modelPosts = fixture.modelRequests.filter(request => request.method === "POST").length;
				await app.command("show me information about the tenant");
				await overview(after, "bravo");
				await app.wait("bravo demo company");
				assert.equal(routeRequests(after, "bravo", virtualSitePath).length, 0);
				assert.equal(fixture.modelRequests.filter(request => request.method === "POST").length, modelPosts);

				const namespaceSelection = requests.length;
				await selectNamespace("default");
				await waitFor(
					() =>
						routeRequests(namespaceSelection, "bravo", NAMESPACE_PATH).some(request => request.method === "GET"),
					"namespace selection inventory request",
				);
				const fields = async (input: string, question: string, ids: string[], paths: string[], marker: string) => {
					const start = requests.length;
					await app.command(input);
					await app.wait(marker);
					await waitFor(async () => {
						const entries = (await journal("bravo", "default")).entries;
						const turn = entries.slice(
							entries.findLastIndex(
								entry =>
									entry.type === "message" &&
									entry.message.role === "user" &&
									(typeof entry.message.content === "string"
										? entry.message.content === question
										: entry.message.content.some(part => part.type === "text" && part.text === question)),
							),
						);
						const calls = turn.flatMap(entry =>
							entry.type === "message" && entry.message.role === "assistant"
								? entry.message.content.flatMap(part => (part.type === "toolCall" ? [part] : []))
								: [],
						);
						const result = turn.find(
							entry =>
								entry.type === "message" &&
								entry.message.role === "toolResult" &&
								entry.message.toolName === TENANT_OVERVIEW_TOOL,
						);
						if (
							!result ||
							!turn.some(
								entry =>
									entry.type === "message" &&
									entry.message.role === "assistant" &&
									entry.message.preparedAnswerFor === TENANT_OVERVIEW_TOOL,
							)
						)
							return;
						assert.equal(calls.length, 1);
						assert.equal(calls[0]?.name, TENANT_OVERVIEW_TOOL);
						assert.deepEqual(calls[0]?.arguments, { mode: "fields", fields: ids });
						return true;
					}, "one scoped Tenant Overview prepared tool call");
					assert.deepEqual(
						requests
							.slice(start)
							.map(request => [request.method, request.route, request.path])
							.sort(),
						paths.map(path => ["GET", "bravo", path]).sort(),
					);
				};
				await fields(
					"What is the tenant IP address?",
					"What is the tenant IP address?",
					["ipv4"],
					["/api/config/tenants/bravo-id/summary"],
					"Default public IPv4 VIP",
				);
				await fields(
					"/tenant-overview Is SSO on and how long do API tokens last?",
					"Is SSO on and how long do API tokens last?",
					["sso", "apiTokenExpiry"],
					[TENANT_SETTINGS_PATH],
					"Max API token expiry",
				);
				await fields(
					"and the idle timeout?",
					"and the idle timeout?",
					["idleTimeout"],
					[TENANT_IDM_PATH],
					"Idle session timeout",
				);
				assert.equal(fixture.modelRequests.filter(request => request.method === "POST").length, modelPosts);
			},
		],
	];
	try {
		for (const [name, run] of scenarios) {
			if (
				tenantOverviewOnly &&
				!/^(?:cold start|bare context opens|tenant picker selects|console names|base row reapply|typed fresh apply|same scope|empty discovery|explicit startup|environment credentials|tenant overview)/.test(
					name,
				)
			)
				continue;
			const start = requests.length;
			try {
				await run();
				assert.deepEqual(fixture.failures, [], "Unexpected loopback requests");
			} catch (cause) {
				throw new Error(
					`Scenario failed: ${name}: ${cause instanceof Error ? cause.message : String(cause)}\n${app.screen()}\nRecent requests: ${JSON.stringify(requests.slice(-8))}`,
					{ cause },
				);
			}
			receipts.push({
				name,
				reads: requests.length - start - writeRequests(start).length,
				writes: writeRequests(start).length,
			});
			console.log(`PASS ${name}`);
		}
	} finally {
		await app.close();
	}
}

try {
	const openssl = Bun.spawn(
		[
			"openssl",
			"req",
			"-x509",
			"-newkey",
			"rsa:2048",
			"-nodes",
			"-days",
			"1",
			"-keyout",
			key,
			"-out",
			certificate,
			"-subj",
			"/CN=127.0.0.1",
			"-addext",
			"subjectAltName=IP:127.0.0.1",
		],
		{ stdout: "ignore", stderr: "pipe" },
	);
	const opensslError = new Response(openssl.stderr).text();
	if ((await openssl.exited) !== 0) throw new Error(await opensslError);
	await mkdir(output, { recursive: true, mode: 0o700 });
	const fixture = namespaceFixture(certificate, key);
	try {
		const profile = await createTerminalUatProfile(variant);
		try {
			if (herdrMode) await Bun.write(join(profile.root, ".zshrc"), "print XCSH_AUDIT_SHELL\n");
			profile.env.HOME = profile.root;
			profile.env.PI_CONFIG_DIR = "config";
			profile.env.NODE_EXTRA_CA_CERTS = certificate;
			const loginProfilesDir = join(profile.env.XDG_CONFIG_HOME, "xcsh", "login-profiles");
			await mkdir(loginProfilesDir, { recursive: true, mode: 0o700 });
			const file = join(loginProfilesDir, `${profileIds.delegated}.json`);
			const saved = JSON.stringify(savedProfile("delegated", fixture.server.url.origin));
			await Bun.write(file, saved);
			if (searchOnly) {
				const failures = await searchInteractions(fixture, profile);
				assert.deepEqual(failures, [], "Every picker must render the caret after each edit");
			} else if (consoleSearch) await runConsoleSearch(fixture, profile);
			else if (inventoryNavigation || inventoryCoverage) await runInventoryNavigation(fixture, profile);
			else if (inventoryInteractions) {
				fixture.options.familyCatalog = true;
				await configureLiteLLM(fixture, profile);
				const app = terminalSession(profile, [
					"--login-profile",
					profileIds.delegated,
					"--model-family",
					"litellm/openai",
				]);
				try {
					try {
						await app.ready();
						await app.wait(":default");
					} catch (cause) {
						const frame = app.screen().trim();
						throw new Error(`Inventory fixture did not start: ${frame.slice(-800)}`, { cause });
					}
					await inventoryRouteInteractions(
						fixture,
						app,
						async () => (await journals(profile.root)).flatMap(journal => journal.entries),
						join(output, "inventory-route-receipt.json"),
						checkoutRevision,
						executable,
						{ columns, rows },
					);
				} finally {
					await app.close();
				}
			} else if (consoleRouting) await runConsoleRouting(fixture, profile);
			else if (startupTranscript) await runStartupTranscript(fixture, profile);
			else await runScenarios(fixture, profile, loginProfilesDir);
			assert.equal(await readFile(file, "utf8"), saved, "Session actions left the saved base profile intact");
		} finally {
			await rm(profile.root, { recursive: true, force: true });
		}
		await Bun.write(
			join(output, "context-namespace-receipt.json"),
			JSON.stringify(
				{
					mode: herdrMode ? "herdr" : executable ? "installed-executable" : "source",
					checkoutRevision,
					executableVersion: executable
						? execFileSync(executable, ["--version"], { encoding: "utf8", timeout: 15_000 }).trim()
						: undefined,
					variant,
					executableSha256: createHash("sha256")
						.update(await readFile(executable ?? process.execPath))
						.digest("hex"),
					scenarios: receipts,
					requests: fixture.requests,
				},
				null,
				2,
			),
		);
	} finally {
		fixture.server.stop(true);
	}
} finally {
	await rm(scratch, { recursive: true, force: true });
}
