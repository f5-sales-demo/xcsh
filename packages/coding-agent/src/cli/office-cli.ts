/**
 * `xcsh office` command handlers.
 *
 * Drives the embedded Office task pane: start its fixed :8444 HTTPS listener
 * (`serve`), emit the unified manifest (`manifest`), or sideload it into a
 * desktop Office app (`sideload`). The serving/embed logic lives in
 * `../browser/office-pane-server`; this module is the thin, testable CLI seam
 * mirroring `stats-cli.ts` / `chrome-cli.ts`.
 */
import { spawnSync } from "node:child_process";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { LOCALIP_HOST } from "../browser/bridge-cert";
import { type HeadlessChatBridge, startHeadlessChatBridge } from "../browser/headless-bridge";
import {
	getOfficePaneDir,
	OFFICE_PANE_PORT,
	type OfficePaneServer,
	OfficePaneUnavailableError,
	readManifest,
	startOfficePaneServer,
} from "../browser/office-pane-server";
import { recycleOfficeServe, supersedeStaleServe } from "../browser/office-serve-lifecycle";

/** The subcommands `xcsh office` accepts (also the Args `options` constraint). */
export const OFFICE_ACTIONS = ["serve", "manifest", "sideload", "recycle"] as const;
export type OfficeAction = (typeof OFFICE_ACTIONS)[number];

/** Desktop Office apps a sideload can target. */
export const OFFICE_APPS = ["excel", "powerpoint", "word"] as const;
export type OfficeApp = (typeof OFFICE_APPS)[number];

export interface OfficeCommandArgs {
	action: OfficeAction;
	/** Target app for `sideload` (defaults to excel). */
	app?: OfficeApp;
	/** Optional output path for `manifest`; when omitted, print to stdout. */
	out?: string;
}

/**
 * Resolve the manifest text and optionally write it to `outPath`. Returns the
 * manifest JSON string. Exposed for unit testing.
 */
export async function writeManifest(outPath?: string): Promise<string> {
	const text = await readManifest();
	if (outPath) {
		await Bun.write(outPath, text);
	}
	return text;
}

/** Injectable seams for {@link startOfficeServe} (defaulted to the real ones). */
export interface OfficeServeDeps {
	startOfficePaneServer: typeof startOfficePaneServer;
	startHeadlessChatBridge: typeof startHeadlessChatBridge;
	supersedeStaleServe: typeof supersedeStaleServe;
	getOfficePaneDir: typeof getOfficePaneDir;
}

const defaultServeDeps: OfficeServeDeps = {
	startOfficePaneServer,
	startHeadlessChatBridge,
	supersedeStaleServe,
	getOfficePaneDir,
};

/** A running `office serve`: the pane file server, the (optional) chat bridge, and
 *  a teardown that disposes both. */
export interface OfficeServeHandle {
	server: OfficePaneServer;
	chat: HeadlessChatBridge | null;
	dispose: () => Promise<void>;
}

/**
 * Start BOTH the :8444 pane file server AND the headless chat bridge, so one
 * `xcsh office serve` yields a working pane (no separately-run bridge). A bridge
 * failure is NON-fatal: the pane still serves and we warn, so `serve` degrades to
 * "pane only" rather than failing outright. Returns a teardown that disposes both.
 * Extracted from {@link runServe} so the start/teardown wiring is unit-testable.
 */
export async function startOfficeServe(
	deps: OfficeServeDeps = defaultServeDeps,
	requireSecureBridge = false,
): Promise<OfficeServeHandle> {
	// Prove there is a pane to serve BEFORE anything is torn down. supersedeStaleServe SIGTERMs a
	// running serve to take the port, so checking afterwards let an install with no pane at all stop
	// the operator's working one and then exit with nothing in its place. Refusing loudly is only an
	// improvement if it refuses before it breaks something.
	await deps.getOfficePaneDir();

	// Step down a stale serve squatting :8444 (e.g. left over from before a
	// `brew upgrade`) so this start binds cleanly instead of "port 8444 in use".
	const superseded = await deps.supersedeStaleServe(OFFICE_PANE_PORT);
	if (superseded.superseded) {
		console.log(
			`Superseded a previous xcsh Office service (PID ${superseded.pid}) that was holding port ${OFFICE_PANE_PORT}.`,
		);
	}
	const server = await deps.startOfficePaneServer();
	let chat: HeadlessChatBridge | null = null;
	try {
		if (requireSecureBridge && !server.secure) {
			throw new Error("The Office pane could not start over HTTPS.");
		}
		chat = await deps.startHeadlessChatBridge();
		if (requireSecureBridge && !chat.bridge.wssPort) {
			throw new Error("The Office chat bridge could not start over secure WebSocket.");
		}
	} catch (err) {
		if (requireSecureBridge) {
			try {
				await chat?.dispose();
			} finally {
				server.stop();
			}
			throw err;
		}
		console.warn(
			`Warning: the chat bridge could not start (${err instanceof Error ? err.message : String(err)}). ` +
				"The task pane will load but chat is unavailable until a bridge is running.",
		);
	}
	return {
		server,
		chat,
		dispose: async () => {
			try {
				await chat?.dispose();
			} finally {
				server.stop();
			}
		},
	};
}

/** Print the service status and hold the listeners open until shutdown. */
async function waitForOfficeShutdown({ server, chat, dispose }: OfficeServeHandle): Promise<void> {
	console.log(`Serving the xcsh Office task pane at ${server.taskpaneUrl}`);
	if (!server.secure) {
		console.warn("Warning: TLS could not be provisioned for the Office pane. The Office WebView requires HTTPS.");
	}
	if (chat?.bridge.wssPort) {
		console.log(
			`Chat bridge ready on wss://${LOCALIP_HOST}:${chat.bridge.wssPort} — the pane connects automatically.`,
		);
	} else if (chat) {
		console.warn("Warning: the chat bridge is ws-only. The Office pane requires a secure WebSocket.");
	}
	console.log("Press Ctrl+C to stop.");
	const { promise, resolve } = Promise.withResolvers<void>();
	process.once("SIGINT", resolve);
	process.once("SIGTERM", resolve);
	try {
		await promise;
		await dispose();
	} finally {
		process.off("SIGINT", resolve);
		process.off("SIGTERM", resolve);
	}
}

async function runServe(): Promise<void> {
	await waitForOfficeShutdown(await startOfficeServe());
}

const OFFICE_WEF_CONTAINERS: Record<OfficeApp, string> = {
	excel: "com.microsoft.Excel",
	powerpoint: "com.microsoft.Powerpoint",
	word: "com.microsoft.Word",
};

/** Publish a complete XML registration in the chosen Office app's container. */
export async function registerMacOfficeManifest(app: OfficeApp, text: string, homeDir = os.homedir()): Promise<string> {
	const manifestId = text.match(/<Id>([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})<\/Id>/i)?.[1];
	if (!manifestId) throw new Error("The bundled XML manifest has no add-in ID.");
	const wef = path.join(homeDir, "Library", "Containers", OFFICE_WEF_CONTAINERS[app], "Data", "Documents", "wef");
	const destination = path.join(wef, `${manifestId}.xml`);
	await fs.mkdir(wef, { recursive: true });
	const staging = await fs.mkdtemp(path.join(wef, ".xcsh-"));
	try {
		const candidate = path.join(staging, "manifest.xml");
		await fs.writeFile(candidate, text);
		await fs.rename(candidate, destination);
	} finally {
		await fs.rm(staging, { recursive: true, force: true });
	}

	// Remove the legacy unified-manifest link only after XML publication succeeds.
	const legacy = path.join(wef, `${manifestId}.manifest.json`);
	try {
		await fs.rm(legacy, { force: true });
	} catch (err) {
		console.warn(`Could not remove the previous Office registration at ${legacy}: ${errorMessage(err)}`);
	}
	return destination;
}

interface MacSideloadDeps {
	readManifest: () => Promise<string>;
	start: () => Promise<OfficeServeHandle>;
	register: typeof registerMacOfficeManifest;
}

const defaultMacSideloadDeps: MacSideloadDeps = {
	readManifest: async () => fs.readFile(path.join(await getOfficePaneDir(), "manifest.xml"), "utf8"),
	start: () => startOfficeServe(defaultServeDeps, true),
	register: registerMacOfficeManifest,
};

class OfficeSideloadError extends Error {}

function errorMessage(err: unknown): string {
	return err instanceof Error ? err.message : String(err);
}

export async function startMacOfficeSideload(
	app: OfficeApp,
	deps: MacSideloadDeps = defaultMacSideloadDeps,
): Promise<OfficeServeHandle & { registration: string }> {
	let manifest: string;
	let handle: OfficeServeHandle;
	try {
		manifest = await deps.readManifest();
		handle = await deps.start();
	} catch (err) {
		throw new OfficeSideloadError(`Could not start the Office service: ${errorMessage(err)}`, { cause: err });
	}
	try {
		const registration = await deps.register(app, manifest);
		return { ...handle, registration };
	} catch (err) {
		const details = [errorMessage(err)];
		try {
			await handle.dispose();
		} catch (cleanupError) {
			details.push(`service cleanup failed: ${errorMessage(cleanupError)}`);
		}
		throw new OfficeSideloadError(`Could not register the xcsh add-in for ${app}: ${details.join("; ")}`, {
			cause: err,
		});
	}
}

async function runMacSideload(app: OfficeApp): Promise<void> {
	const handle = await startMacOfficeSideload(app);
	console.log(`Registered the xcsh add-in for ${app} at ${handle.registration}.`);
	console.log("Reopen the Office app and select xcsh on the Home ribbon.");
	await waitForOfficeShutdown(handle);
}

/** The existing unified-manifest helper interface for non-macOS hosts. */
async function runUnifiedSideload(app: OfficeApp): Promise<void> {
	const manifestPath = path.join(await getOfficePaneDir(), "manifest.json");
	console.log(`Sideloading ${manifestPath} into ${app} (requires office-addin-debugging on PATH)...`);
	const result = spawnSync("office-addin-debugging", ["start", manifestPath, "desktop", "--app", app], {
		stdio: "inherit",
	});
	if ((result.error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") {
		throw new OfficeSideloadError(
			"office-addin-debugging was not found on PATH. Install it with npm i -g office-addin-debugging.",
		);
	}
	if (result.error) throw result.error;
	if (result.status !== 0) {
		throw new OfficeSideloadError(`office-addin-debugging failed (${result.signal ?? `status ${result.status}`}).`);
	}
}

/**
 * Foreground commands, injectable so dispatch can be tested without opening listeners.
 */
export interface OfficeCommandDeps {
	sideload: (app: OfficeApp) => Promise<void>;
	serve: () => Promise<void>;
}

const defaultCommandDeps: OfficeCommandDeps = {
	sideload:
		process.platform === "darwin"
			? runMacSideload
			: async app => {
					await runUnifiedSideload(app);
					await runServe();
				},
	serve: runServe,
};

/** Dispatch an `xcsh office <action>` invocation. */
export async function runOfficeCommand(
	args: OfficeCommandArgs,
	deps: OfficeCommandDeps = defaultCommandDeps,
): Promise<void> {
	try {
		await dispatchOfficeCommand(args, deps);
	} catch (err) {
		if (!(err instanceof OfficePaneUnavailableError || err instanceof OfficeSideloadError)) throw err;
		console.error(err.message);
		process.exitCode = 1;
	}
}

async function dispatchOfficeCommand(args: OfficeCommandArgs, deps: OfficeCommandDeps): Promise<void> {
	switch (args.action) {
		case "serve":
			await deps.serve();
			return;
		case "manifest": {
			const text = await writeManifest(args.out);
			if (args.out) {
				console.log(`Wrote manifest to ${args.out}`);
			} else {
				console.log(text);
			}
			return;
		}
		case "sideload":
			await deps.sideload(args.app ?? "excel");
			return;
		case "recycle":
			console.log(await recycleOfficeServe());
			return;
	}
}
