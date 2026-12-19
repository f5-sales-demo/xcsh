import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PtySession } from "@f5-sales-demo/pi-natives";
import { MANAGED_TENANTS_PATH } from "../src/services/xcsh-delegated-access";
import { NAMESPACE_PATH } from "../src/services/xcsh-namespace";
import type { ContextChangeEntry, FileEntry, SessionHeader } from "../src/session/session-manager";
import { credentials, namespaceFixture, profileIds, type Route, savedProfile } from "./context-namespace-uat-fixture";
import { createCaptureTerminal } from "./terminal-capture";
import { createTerminalUatProfile } from "./terminal-uat-profile";

const [output, executable] = process.argv.slice(2);
if (!output) throw new Error("Usage: bun scripts/context-namespace-uat.ts OUTPUT_DIRECTORY [INSTALLED_EXECUTABLE]");

const rows = 34;
const columns = 120;
const enter = "\r";
const esc = "\x1b";
const down = "\x1b[B";
const pageUp = "\x1b[5~";
const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
const scratch = await mkdtemp(join(tmpdir(), "xcsh-namespace-uat-tls-"));
const certificate = join(scratch, "certificate.pem");
const key = join(scratch, "key.pem");

type Profile = Awaited<ReturnType<typeof createTerminalUatProfile>>;
type Fixture = ReturnType<typeof namespaceFixture>;

async function waitFor<T>(
	check: () => T | undefined | false | Promise<T | undefined | false>,
	label: string,
): Promise<T> {
	const deadline = performance.now() + 15_000;
	do {
		const result = await check();
		if (result) return result;
		await Bun.sleep(30);
	} while (performance.now() < deadline);
	throw new Error(`Timed out waiting for ${label}`);
}

function terminalSession(profile: Profile, flags: string[]) {
	const terminal = createCaptureTerminal(columns, rows);
	const pty = new PtySession();
	let updates = Promise.resolve();
	let ended = false;
	const bracketedPaste = "\x1b[?2004h";
	let outputTail = "";
	let editorGeneration = 0;
	const args = executable ? [executable, ...profile.args.slice(2), ...flags] : [...profile.args, ...flags];
	const command = ["env", "-i", ...Object.entries(profile.env).map(([k, v]) => `${k}=${v}`), ...args]
		.map(quote)
		.join(" ");
	const done = pty
		.start({ command, cwd: profile.cwd, cols: columns, rows, timeoutMs: 180_000 }, (_error, chunk) => {
			const received = outputTail + chunk;
			editorGeneration += received.split(bracketedPaste).length - 1;
			outputTail = received.slice(1 - bracketedPaste.length);
			updates = updates.then(() => new Promise<void>(resolve => terminal.write(chunk, resolve)));
		})
		.finally(() => {
			ended = true;
		});
	const screen = () =>
		Array.from(
			{ length: rows },
			(_, row) =>
				terminal.buffer.active.getLine(terminal.buffer.active.viewportY + row)?.translateToString(true) ?? "",
		).join("\n");
	const wait = (label: string, match: (view: string) => boolean = view => view.includes(label)) =>
		waitFor(async () => {
			await updates;
			if (ended) throw new Error("Terminal exited");
			return match(screen());
		}, label);
	const send = (...keys: string[]) => {
		for (const key of keys) pty.write(key);
	};
	return {
		screen,
		wait,
		send,
		command: (text: string) => send(text, enter),
		generation: () => editorGeneration,
		ready: (after = 0) => wait("editor input", () => editorGeneration > after),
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

async function journals(root: string) {
	const result: { file: string; header: SessionHeader; state: ContextChangeEntry | undefined }[] = [];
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
		const state = entries.findLast((entry): entry is ContextChangeEntry => entry.type === "context_change");
		result.push({ file, header, state });
	}
	return result;
}

const receipts: { name: string; reads: number; writes: number }[] = [];
async function runScenarios(fixture: Fixture, profile: Profile, contexts: string) {
	let app = terminalSession(profile, []);
	const { options, requests, objects, server } = fixture;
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
	const closePicker = (label: string) => app.wait(`closed ${label}`, view => !view.includes(label));
	const list = async (route: Route, expected: string, credential = "delegated") => {
		const after = requests.length;
		app.command("/namespace list");
		await waitFor(
			() => routeRequests(after, route).some(r => r.credential === credential),
			`${route} inventory request`,
		);
		await app.wait(expected);
	};
	const journal = (route: Route, name: string, profileId = profileIds.delegated, origin = server.url.origin) =>
		waitFor(
			async () =>
				(await journals(profile.root)).find(
					({ header, state }) =>
						header.contextBinding?.profileId === profileId &&
						header.contextBinding.origin === origin &&
						(route === "operating"
							? header.contextBinding.tenant.kind === "operating"
							: header.contextBinding.tenant.kind === "managed" &&
								header.contextBinding.tenant.tenantId === `${route}-id`) &&
						state?.namespace === name &&
						(route === "operating" || state.managedRoute === route),
				),
			`${route} journal at ${name}`,
		);
	const applyProfile = (id = profileIds.delegated) => app.command(`/context activate ${id}`);
	const switchTenant = async (selector: string, route: Route, name: string) => {
		const after = requests.length;
		app.command(`/tenant ${selector}`);
		await waitFor(() => routeRequests(after, route).length, `${route} verification`);
		await app.wait(`:${name}`);
	};
	const review = async (verb: string, command: string, confirm = true, beforeConfirm?: () => void) => {
		const after = requests.length;
		app.command(`/namespace ${command}`);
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
		app.command(`/namespace use ${name}`);
		await app.wait(`:${name}`);
	};
	const replay = async (...flags: string[]) => {
		await app.close();
		app = terminalSession(profile, flags);
		await app.ready();
	};
	const editProfile = async (id: string, token: string, origin?: string) => {
		app.command(`/context edit ${id}`);
		await app.wait("Operating tenant API URL");
		if (origin) app.send("\x15", origin);
		app.send(enter);
		await app.wait("API token");
		app.send(token, enter);
	};
	let wizardProfileId: string;

	const scenarios: [string, () => Promise<void>][] = [
		[
			"cold start without model or applied profile",
			async () => {
				await app.ready();
				await app.wait("Connect a model provider");
				app.command("Explain why this draft stays in the editor");
				await app.wait("Connect a model provider with /login, then submit again.");
				await app.wait("Explain why this draft stays in the editor");
				app.send("\x15");
				app.command("/namespace list");
				await app.wait("Choose an F5 XC profile with /context first.");
				assert.equal(requests.length, 0);
			},
		],
		[
			"bare context opens base profile and selects operating",
			async () => {
				app.command("/context");
				await app.wait("Choose a profile");
				app.send(enter);
				await picker("alpha", "bravo");
				assert.equal(
					requests.some(request => request.path === NAMESPACE_PATH),
					false,
					"Picker waits before verification",
				);
				app.send(enter);
				await app.wait("127:default");
				await list("operating", "operating-only");
				await selectNamespace("operating-only");
				await journal("operating", "operating-only");
			},
		],
		[
			"tenant picker selects managed alpha and guided namespace is journaled",
			async () => {
				app.command("/tenant");
				await picker("alpha", "bravo");
				app.send(down, enter);
				await app.wait("alpha:default");
				await list("alpha", "alpha-only");
				app.command("/namespace");
				await app.wait("Search namespaces:");
				app.send("alpha-only");
				await app.wait("Search namespaces: alpha-only");
				app.send(enter);
				await app.wait("alpha:alpha-only");
				await journal("alpha", "alpha-only");
			},
		],
		[
			"base row reapply while managed waits and Escape retains managed journal",
			async () => {
				const before = await journal("alpha", "alpha-only");
				app.command("/context activate");
				await app.wait("Choose a profile");
				const after = requests.length;
				app.send(pageUp);
				await app.wait("base saved-profile row", view => /❯ 127\s/.test(view));
				app.send(enter);
				await picker("alpha", "bravo");
				assert.equal(routeRequests(after, "operating").length, 0);
				assert.equal(routeRequests(after, "bravo").length, 0);
				app.send(esc);
				await app.wait("Choose a profile");
				app.send(esc);
				await closePicker("Choose a profile");
				await app.wait("alpha:alpha-only");
				await list("alpha", "alpha-only");
				assert.equal((await journal("alpha", "alpha-only")).header.id, before.header.id);
			},
		],
		[
			"typed fresh apply returns to the operating journal and Tab pins alpha",
			async () => {
				const before = await journal("operating", "operating-only");
				applyProfile();
				await picker("alpha", "bravo");
				app.send(enter);
				await app.wait(":operating-only");
				await list("operating", "operating-only");
				assert.equal((await journal("operating", "operating-only")).header.id, before.header.id);
				app.send("/tenant al");
				await app.wait("alpha pinned suggestion", view => /❯ alpha +alpha-id/.test(view));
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
				await switchTenant("alpha@alpha-id", "alpha", "alpha-only");
				await app.wait("Already using this tenant.");
				await switchTenant("--operating", "operating", "operating-only");
				await switchTenant("alpha", "alpha", "alpha-only");
				options.mismatchedRoute = "bravo";
				app.command("/tenant");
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
				app.command("/tenant");
				await app.wait("invalid response");
				await picker("Retry discovery");
				options.discovery = "paged";
				app.send(down, enter);
				await picker("alpha", "Next page");
				app.send(down, down, enter);
				await picker("bravo", "Previous page");
				assert(requests.some(request => request.path === MANAGED_TENANTS_PATH && request.cursor === "second"));
				app.send("zz");
				await app.wait("No matching managed tenants.");
				await picker();
				app.send(esc);
				await app.wait("alpha:alpha-only");
				options.discovery = "normal";
			},
		],
		[
			"namespace Tab, verb collision and protected delete are scope-qualified",
			async () => {
				for (const prefix of ["", "use ", "get ", "update ", "delete "]) {
					app.send(`/namespace ${prefix}alpha-o`);
					await app.wait("alpha-only completion", view => /❯ alpha-only +Namespace/.test(view));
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
				app.command("/namespace delete default");
				await app.wait("is a built-in namespace and cannot be created or deleted");
				assert.equal(writeRequests(after).length, 0);
			},
		],
		[
			"partial, malformed and denied inventory keep selection and offer retry",
			async () => {
				for (const mode of ["partial", "malformed", "denied"] as const) {
					options.inventory = mode;
					app.command("/namespace");
					await app.wait("Retry or enter a name.");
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
				app.command("/namespace get uat-crud");
				await app.wait('"description": "initial description"');
				const duplicate = requests.length;
				app.command("/namespace create uat-crud");
				await app.wait("That namespace already exists.");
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
				app.command('/namespace update uat-crud --description "denied"');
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
				assert.equal((await journal("alpha", "uat-crud")).header.id, alpha.header.id);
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
			"creation converges after delayed visibility or ambiguous acknowledgement",
			async () => {
				for (const [mode, choice] of [
					["delayed", enter],
					["ambiguous", esc],
				] as const) {
					const name = `uat-${mode}`;
					options.write = mode;
					const after = await review("create", `create ${name}`);
					await app.wait("Use namespace");
					assertWrite(after, "POST", "alpha", NAMESPACE_PATH);
					assert(objects.get("alpha")?.has(name));
					app.send(choice);
					await closePicker("Use namespace");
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
			"startup recall restores alpha journal after process restart",
			async () => {
				const before = await journal("alpha", "default");
				const after = requests.length;
				await replay();
				await app.wait("alpha:default");
				await list("alpha", "alpha-only");
				assert(routeRequests(after, "alpha").length >= 2);
				assert.equal((await journal("alpha", "default")).header.id, before.header.id);
			},
		],
		[
			"tenant resume starts a new journal and restores an earlier journal within alpha",
			async () => {
				const alpha = await journal("alpha", "default");
				app.command("/resume");
				await app.wait("Resume tenant session");
				await app.wait(alpha.header.id);
				const initial = app.generation();
				app.send(enter);
				await app.ready(initial);
				await list("alpha", "alpha-only");
				await selectNamespace("list");
				const newer = await journal("alpha", "list");
				assert.notEqual(newer.header.id, alpha.header.id);

				app.command("/resume");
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
				assert(routeRequests(after, "alpha").length > 0);
				assert.equal((await journal("alpha", "default")).header.id, alpha.header.id);
			},
		],
		[
			"verified empty delegated discovery applies operating; plain denial also applies",
			async () => {
				options.discovery = "empty";
				applyProfile();
				await app.wait(":operating-only");
				await list("operating", "operating-only");
				options.discovery = "normal";
				await Bun.write(
					join(contexts, `${profileIds.plain}.json`),
					JSON.stringify(savedProfile("plain", server.url.origin)),
				);
				applyProfile(profileIds.plain);
				await app.wait("127:default");
				await list("operating", "operating-only", "plain");
				app.command("/context activate 127");
				await app.wait("Ambiguous context.");
			},
		],
		[
			"wizard cancellation preserves outgoing scope and a saved profile can be applied later",
			async () => {
				const before = await readdir(contexts);
				app.command("/context create");
				await app.wait("Operating tenant API URL");
				app.send(esc);
				await closePicker("Operating tenant API URL");
				assert.deepEqual(await readdir(contexts), before);
				app.command("/context create");
				await app.wait("Operating tenant API URL");
				app.send(server.url.origin, enter);
				await app.wait("API token");
				app.send(credentials.wizard, enter);
				await picker("alpha", "bravo");
				assert.equal((await readdir(contexts)).length, before.length + 1);
				app.send(esc);
				await closePicker("Search managed tenants:");
				await list("operating", "operating-only", "plain");
				const saved = (await readdir(contexts)).filter(file => !before.includes(file));
				assert.equal(saved.length, 1);
				wizardProfileId = saved[0].slice(0, -".json".length);
				app.command(`/context activate ${wizardProfileId}`);
				await picker("alpha", "bravo");
				app.send(down, enter);
				await app.wait("alpha:default");
				await list("alpha", "alpha-only", "wizard");
				await selectNamespace("alpha-only");
				await journal("alpha", "alpha-only", wizardProfileId);
				app.command("/context -");
				await app.wait("127:default");
				await list("operating", "operating-only", "plain");
			},
		],
		[
			"profile reports, save-only edit, same-origin rotation and endpoint changes",
			async () => {
				const id = wizardProfileId;
				const file = join(contexts, `${id}.json`);
				const before = await journal("alpha", "alpha-only", id);
				for (const [command, title, line] of [
					["show", "Profile details", `API URL: ${server.url.origin}`],
					["validate", "Profile validation", "Checked: Operating tenant namespace access"],
				]) {
					app.command(`/context ${command} ${id}`);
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

				app.command(`/context activate ${id}`);
				await picker("alpha", "bravo");
				app.send(down, enter);
				await app.wait("alpha:alpha-only");
				const after = requests.length;
				const active = app.generation();
				await editProfile(id, credentials.wizard);
				await app.ready(active);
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
					app.command(`/context delete ${id}`);
					await app.wait("Cannot delete the active profile.");
					applyProfile(profileIds.plain);
					await app.wait("127:default");
				} finally {
					replacement.stop(true);
				}

				for (const confirm of [false, true]) {
					app.command(`/context delete ${id}`);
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
				profile.env.ANTHROPIC_API_KEY = "fixture-model-key";
				await Bun.write(
					join(profile.agentDir, "models.yml"),
					JSON.stringify({
						providers: { anthropic: { baseUrl: server.url.origin, apiKey: "fixture-model-key" } },
					}),
				);
				const after = requests.length;
				await replay("--context", profileIds.delegated, "--provider", "anthropic", "--model", "claude-sonnet-4-5");
				await app.wait(":operating-only");
				assert.equal(
					requests.slice(after).some(request => request.route !== "operating"),
					false,
				);
				await selectNamespace("default");
				await app.wait("Choose an application namespace");
				for (const type of ["builtins", "empty"] as const) {
					options.inventory = type;
					app.command("/namespace list");
					await app.wait("Create an application namespace if your key has permission");
					await app.wait(type === "builtins" ? "shared" : "0 namespaces visible to the active connection");
				}
				options.inventory = "partial";
				app.command("/namespace list");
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
				app.command("/namespace list");
				await app.wait("Choose an F5 XC profile with /context first.");
				delete profile.env.XCSH_API_URL;
				delete profile.env.XCSH_API_TOKEN;
				await replay("--no-session");
				applyProfile();
				await app.wait("127:default");
				await list("operating", "operating-only");
				await selectNamespace("ephemeral-marker");
				assert.equal(
					requests
						.slice(after)
						.some(request => request.route !== "operating" || request.path === MANAGED_TENANTS_PATH),
					false,
				);
				assert.deepEqual(await journals(profile.root), before);
			},
		],
	];
	try {
		for (const [name, run] of scenarios) {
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
		const profile = await createTerminalUatProfile({ columns, rows, theme: "dark", symbols: "unicode" });
		try {
			profile.env.HOME = profile.root;
			profile.env.PI_CONFIG_DIR = "config";
			profile.env.NODE_EXTRA_CA_CERTS = certificate;
			const contexts = join(profile.env.XDG_CONFIG_HOME, "xcsh", "contexts");
			await mkdir(contexts, { recursive: true, mode: 0o700 });
			const file = join(contexts, `${profileIds.delegated}.json`);
			const saved = JSON.stringify(savedProfile("delegated", fixture.server.url.origin));
			await Bun.write(file, saved);
			await runScenarios(fixture, profile, contexts);
			assert.equal(await readFile(file, "utf8"), saved, "Session actions left the saved base profile intact");
		} finally {
			await rm(profile.root, { recursive: true, force: true });
		}
		await Bun.write(
			join(output, "context-namespace-receipt.json"),
			JSON.stringify(
				{
					mode: executable ? "installed-executable" : "source",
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
