import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { OfficePaneUnavailableError } from "../src/browser/office-pane-server";
import {
	type OfficeServeDeps,
	registerMacOfficeManifest,
	runOfficeCommand,
	startMacOfficeSideload,
	startOfficeServe,
} from "../src/cli/office-cli";

/** A supersede seam that records it ran and reports nothing stale (no-op). */
function noopSupersede() {
	const calls: Array<number | undefined> = [];
	const fn: OfficeServeDeps["supersedeStaleServe"] = async port => {
		calls.push(port);
		return { superseded: false };
	};
	return { fn, calls };
}

function fakePaneServer() {
	const state = { stopped: false };
	return {
		state,
		server: {
			port: 8444,
			url: "https://127-0-0-1.local-ip.sh:8444",
			taskpaneUrl: "https://127-0-0-1.local-ip.sh:8444/taskpane.html",
			secure: true,
			stop: () => {
				state.stopped = true;
			},
		},
	};
}

describe("startOfficeServe", () => {
	test("starts BOTH the pane server and the chat bridge; dispose tears down both", async () => {
		const pane = fakePaneServer();
		const chat = { disposed: false };
		const supersede = noopSupersede();
		const deps: OfficeServeDeps = {
			getOfficePaneDir: (async () => "/fixture/pane/dist") as OfficeServeDeps["getOfficePaneDir"],
			startOfficePaneServer: (async () => pane.server) as OfficeServeDeps["startOfficePaneServer"],
			startHeadlessChatBridge: (async () => ({
				bridge: { port: 19222, wssPort: 19322 },
				dispose: async () => {
					chat.disposed = true;
				},
			})) as unknown as OfficeServeDeps["startHeadlessChatBridge"],
			supersedeStaleServe: supersede.fn,
		};

		const handle = await startOfficeServe(deps);
		expect(handle.server).toBe(pane.server);
		expect(handle.chat).not.toBeNull();
		// A stale serve is always stepped down before binding the pane.
		expect(supersede.calls).toEqual([8444]);

		await handle.dispose();
		expect(chat.disposed).toBe(true);
		expect(pane.state.stopped).toBe(true);
	});

	test("a bridge-start failure is NON-fatal: the pane still serves (chat=null), dispose still stops the pane", async () => {
		const pane = fakePaneServer();
		const deps: OfficeServeDeps = {
			getOfficePaneDir: (async () => "/fixture/pane/dist") as OfficeServeDeps["getOfficePaneDir"],
			startOfficePaneServer: (async () => pane.server) as OfficeServeDeps["startOfficePaneServer"],
			startHeadlessChatBridge: (async () => {
				throw new Error("bridge boom");
			}) as unknown as OfficeServeDeps["startHeadlessChatBridge"],
			supersedeStaleServe: noopSupersede().fn,
		};

		const handle = await startOfficeServe(deps);
		expect(handle.server).toBe(pane.server);
		expect(handle.chat).toBeNull();

		await handle.dispose();
		expect(pane.state.stopped).toBe(true);
	});

	test("strict startup releases the pane and bridge when there is no secure WebSocket", async () => {
		const pane = fakePaneServer();
		const chat = { disposed: false };
		const deps: OfficeServeDeps = {
			getOfficePaneDir: async () => "/fixture/pane/dist",
			startOfficePaneServer: async () => pane.server,
			startHeadlessChatBridge: (async () => ({
				bridge: { port: 19242, wssPort: 0 },
				dispose: async () => {
					chat.disposed = true;
				},
			})) as unknown as OfficeServeDeps["startHeadlessChatBridge"],
			supersedeStaleServe: noopSupersede().fn,
		};

		await expect(startOfficeServe(deps, true)).rejects.toThrow(/secure WebSocket/);
		expect(chat.disposed).toBe(true);
		expect(pane.state.stopped).toBe(true);
	});

	test("a supersede failure (foreign holder on :8444) propagates — serve does NOT bind over a stranger", async () => {
		const pane = fakePaneServer();
		let paneStarted = false;
		const deps: OfficeServeDeps = {
			getOfficePaneDir: (async () => "/fixture/pane/dist") as OfficeServeDeps["getOfficePaneDir"],
			startOfficePaneServer: (async () => {
				paneStarted = true;
				return pane.server;
			}) as OfficeServeDeps["startOfficePaneServer"],
			startHeadlessChatBridge: (async () => ({
				bridge: { port: 19222, wssPort: 19322 },
				dispose: async () => {},
			})) as unknown as OfficeServeDeps["startHeadlessChatBridge"],
			supersedeStaleServe: (async () => {
				throw new Error("Port 8444 is held by PID 4321, which isn't an xcsh office serve.");
			}) as OfficeServeDeps["supersedeStaleServe"],
		};

		await expect(startOfficeServe(deps)).rejects.toThrow(/isn't an xcsh office serve/);
		expect(paneStarted).toBe(false);
	});

	/**
	 * Prove we can serve BEFORE killing what is already serving.
	 *
	 * `supersedeStaleServe` SIGTERMs a running `office serve` so the new one can take :8444. Checking
	 * pane availability after that means an npm-installed xcsh — which has no pane at all — stops the
	 * operator's working brew-installed pane and then exits with nothing in its place. Refusing loudly
	 * is only an improvement if it refuses before it breaks something.
	 */
	test("does not supersede a running serve when it has no pane to replace it with", async () => {
		const calls: string[] = [];
		const deps: OfficeServeDeps = {
			getOfficePaneDir: (async () => {
				throw new OfficePaneUnavailableError("no pane in this install", "packaged");
			}) as OfficeServeDeps["getOfficePaneDir"],
			supersedeStaleServe: (async () => {
				calls.push("supersede");
				return { superseded: false };
			}) as unknown as OfficeServeDeps["supersedeStaleServe"],
			startOfficePaneServer: (async () => {
				calls.push("start");
				throw new Error("unreachable");
			}) as OfficeServeDeps["startOfficePaneServer"],
			startHeadlessChatBridge: (async () => ({
				bridge: { port: 1, wssPort: 2 },
				dispose: async () => {},
			})) as unknown as OfficeServeDeps["startHeadlessChatBridge"],
		};

		await expect(startOfficeServe(deps)).rejects.toThrow(OfficePaneUnavailableError);
		expect(calls).toEqual([]);
	});
});

describe("macOS Office registration", () => {
	const ID = "6d3b8a41-2f5c-4e7a-9b0d-1c2e3f4a5b6c";
	const xml = `<OfficeApp><Id>${ID}</Id></OfficeApp>`;
	const wef = (home: string, app: string) =>
		path.join(home, "Library", "Containers", `com.microsoft.${app}`, "Data", "Documents", "wef");
	let home = "";
	beforeEach(() => {
		home = fs.mkdtempSync(path.join(os.tmpdir(), "xcsh-wef-"));
	});
	afterEach(() => {
		fs.rmSync(home, { recursive: true, force: true });
	});

	test("replaces only the selected application's registration on repeat sideload", async () => {
		const word = wef(home, "Word");
		const powerpoint = wef(home, "Powerpoint");
		fs.mkdirSync(word, { recursive: true });
		fs.mkdirSync(powerpoint, { recursive: true });
		const other = path.join(word, "another-add-in.xml");
		const legacy = path.join(word, `${ID}.manifest.json`);
		const otherApp = path.join(powerpoint, `${ID}.manifest.json`);
		fs.writeFileSync(other, "unchanged");
		fs.symlinkSync(path.join(home, "missing.json"), legacy);
		fs.writeFileSync(otherApp, "unchanged");

		const output = await registerMacOfficeManifest("word", xml, home);
		expect(output).toBe(path.join(word, `${ID}.xml`));
		expect(fs.readFileSync(output, "utf8")).toBe(xml);
		const updated = xml.replace("</OfficeApp>", "<Version>2.0.0.0</Version></OfficeApp>");
		expect(await registerMacOfficeManifest("word", updated, home)).toBe(output);
		expect(fs.readFileSync(output, "utf8")).toBe(updated);
		expect(fs.readFileSync(other, "utf8")).toBe("unchanged");
		expect(fs.readFileSync(otherApp, "utf8")).toBe("unchanged");
		expect(fs.readdirSync(word).sort()).toEqual([`${ID}.xml`, "another-add-in.xml"].sort());
	});

	test("discards staging files and preserves the previous registration if publication fails", async () => {
		const excel = wef(home, "Excel");
		const destination = path.join(excel, `${ID}.xml`);
		fs.mkdirSync(destination, { recursive: true });
		const legacy = path.join(excel, `${ID}.manifest.json`);
		fs.writeFileSync(legacy, "previous");

		await expect(registerMacOfficeManifest("excel", xml, home)).rejects.toThrow();
		expect(fs.readFileSync(legacy, "utf8")).toBe("previous");
		expect(fs.readdirSync(excel).sort()).toEqual([`${ID}.manifest.json`, `${ID}.xml`].sort());
	});

	test("reports startup and registration failures separately and disposes a started service", async () => {
		const pane = fakePaneServer();
		const calls: string[] = [];
		const register = async () => {
			calls.push("register");
			throw new Error("permission denied");
		};
		const deps = {
			readManifest: async () => xml,
			start: async () => {
				throw new Error("port unavailable");
			},
			register,
		};
		await expect(startMacOfficeSideload("excel", deps)).rejects.toThrow(/start.*port unavailable/i);
		expect(calls).toEqual([]);

		await expect(
			startMacOfficeSideload("excel", {
				...deps,
				start: async () => {
					calls.push("start");
					return {
						server: pane.server,
						chat: null,
						dispose: async () => {
							calls.push("dispose");
							pane.server.stop();
						},
					};
				},
			}),
		).rejects.toThrow(/register.*permission denied/i);
		expect(calls).toEqual(["start", "register", "dispose"]);
		expect(pane.state.stopped).toBe(true);
	});
});

describe("Office command dispatch", () => {
	test("defaults to Excel when no app is given and waits for sideload to finish", async () => {
		const { promise, resolve } = Promise.withResolvers<void>();
		const calls: string[] = [];
		const run = runOfficeCommand(
			{ action: "sideload" },
			{
				sideload: async app => {
					calls.push(app);
					await promise;
				},
				serve: async () => {
					calls.push("serve");
				},
			},
		);
		expect(calls).toEqual(["excel"]);
		resolve();
		await run;
		expect(calls).toEqual(["excel"]);
	});
});

/**
 * The command boundary turns an absent pane into advice, and leaves everything else alone.
 *
 * The published npm form of xcsh carries `office` with no pane bundle, so any action can legitimately
 * find nothing to work with. That is a fact about the install rather than a defect, and it earns a
 * remedy and a non-zero exit — not the uncaught ENOENT with an internal path that 19.103.3 produced.
 *
 * The second test is the important half. Catching broadly here would swallow the next real failure,
 * which is precisely how the silent 404 survived in the first place.
 */
describe("runOfficeCommand and an unavailable pane", () => {
	// Restores a NUMBER, never `undefined`. Assigning undefined to process.exitCode is a no-op in Bun,
	// so an earlier version of this helper left the 1 that runOfficeCommand sets in place — and since
	// bun test honours the process's exit code, the whole suite exited 1 while reporting "0 fail". CI
	// caught it; locally the file passed and only its status disagreed.
	const withExitCode = async (fn: () => Promise<void>): Promise<number | undefined> => {
		const before = process.exitCode ?? 0;
		process.exitCode = 0;
		try {
			await fn();
			return process.exitCode;
		} finally {
			process.exitCode = before;
		}
	};

	test("reports the remedy and exits non-zero instead of throwing", async () => {
		const said: string[] = [];
		const error = console.error;
		console.error = (...parts: unknown[]) => {
			said.push(parts.join(" "));
		};
		try {
			const code = await withExitCode(async () => {
				await runOfficeCommand(
					{ action: "serve" },
					{
						sideload: async () => {},
						serve: async () => {
							throw new OfficePaneUnavailableError("no pane here, install the binary", "packaged");
						},
					},
				);
			});
			expect(code).toBe(1);
			expect(said.join(" ")).toContain("no pane here, install the binary");
		} finally {
			console.error = error;
		}
	});

	test("rethrows anything that is not an unavailable pane", async () => {
		await expect(
			runOfficeCommand(
				{ action: "serve" },
				{
					sideload: async () => {},
					serve: async () => {
						throw new Error("a real defect, with a stack worth keeping");
					},
				},
			),
		).rejects.toThrow(/a real defect/);
	});
});
