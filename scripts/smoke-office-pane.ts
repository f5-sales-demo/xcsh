/** Exercise the embedded Office pane through a packaged xcsh executable. */
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

const ORIGIN = "https://127-0-0-1.local-ip.sh:8444";
const STARTUP_MS = 60_000;
const REQUEST_MS = 5_000;

async function assertOfficeHandshake(url: string): Promise<void> {
	const socket = new WebSocket(url, { headers: { Origin: ORIGIN } });
	const { promise, resolve, reject } = Promise.withResolvers<void>();
	const timer = setTimeout(() => reject(new Error("Timed out waiting for the Office WebSocket handshake.")), REQUEST_MS);
	socket.addEventListener("open", () => socket.send(JSON.stringify({ type: "hello", version: "1", host: "excel" })), { once: true });
	socket.addEventListener("error", () => reject(new Error("Could not connect to the secure Office WebSocket.")), {
		once: true,
	});
	socket.addEventListener("close", () => reject(new Error("The Office WebSocket closed before its handshake.")), {
		once: true,
	});
	socket.addEventListener("message", ({ data }) => {
		try {
			const frame = JSON.parse(String(data));
			if (frame.type !== "hello_ack") return;
			if (frame.serveKind !== "office") throw new Error("The WebSocket responded as a different service.");
			resolve();
		} catch (err) {
			reject(err);
		}
	});
	try {
		await promise;
	} finally {
		clearTimeout(timer);
		socket.close();
	}
}

export async function smokeOfficePane(binary: string): Promise<void> {
	// Check the fixed port before running a command that can replace an xcsh listener.
	const probe = Bun.serve({ hostname: "127.0.0.1", port: 8444, fetch: () => new Response() });
	await probe.stop(true);

	const scratch = await fs.mkdtemp(path.join(os.tmpdir(), "xcsh-office-smoke-"));
	try {
		const env = {
			...Bun.env,
			HOME: scratch,
			TMPDIR: scratch,
			XDG_CONFIG_HOME: scratch,
			XDG_CACHE_HOME: scratch,
			XDG_STATE_HOME: scratch,
			XDG_DATA_HOME: scratch,
			PI_CODING_AGENT_DIR: path.join(scratch, "agent"),
			PI_DEV: "1",
		};
		const manifestPath = path.join(scratch, "manifest.json");
		const manifest = Bun.spawnSync([binary, "office", "manifest", "--out", manifestPath], {
			cwd: scratch,
			env,
			timeout: STARTUP_MS,
		});
		if (manifest.exitCode !== 0) throw new Error(`Could not read the embedded Office manifest: ${manifest.stderr}`);
		const paneUrl = (await Bun.file(manifestPath).json()).extensions[0].runtimes[0].code.page;
		if (new URL(paneUrl).origin !== ORIGIN) throw new Error(`Unexpected embedded Office pane URL: ${paneUrl}`);

		const child = Bun.spawn([binary, "office", "serve"], { cwd: scratch, env, stdout: "pipe", stderr: "pipe" });
		const { promise, resolve, reject } = Promise.withResolvers<string>();
		const timer = setTimeout(() => reject(new Error("Office service did not report a secure bridge.")), STARTUP_MS);
		let stdout = "";
		const decoder = new TextDecoder();
		const output = child.stdout.pipeTo(new WritableStream<Uint8Array>({
			write(chunk) {
				stdout = (stdout + decoder.decode(chunk, { stream: true })).slice(-8192);
				const url = stdout.match(/Chat bridge ready on (wss:\/\/127-0-0-1\.local-ip\.sh:\d+) /)?.[1];
				if (url) resolve(url);
			},
		}));
		const stderr = new Response(child.stderr).text();
		void child.exited.then(code => reject(new Error(`Office service exited with status ${code}.`)));

		let failure: unknown;
		try {
			const bridgeUrl = await promise;
			const assets = [
				[paneUrl, "text/html"],
				[`${ORIGIN}/taskpane.js`, "javascript"],
				[`${ORIGIN}/assets/panel.css`, "text/css"],
				[`${ORIGIN}/fonts/Temml.woff2`, "font/woff2"],
				[`${ORIGIN}/assets/icon-32.png`, "image/png"],
				[`${ORIGIN}/manifest.xml`, "xml"],
			];
			await Promise.all(assets.map(async ([url, mime]) => {
				const response = await fetch(url, { signal: AbortSignal.timeout(REQUEST_MS) });
				if (!response.ok || !response.headers.get("content-type")?.includes(mime) || (await response.bytes()).length === 0) {
					throw new Error(`Unexpected Office asset response for ${url} (HTTP ${response.status}).`);
				}
			}));
			await assertOfficeHandshake(bridgeUrl);
		} catch (err) {
			failure = err;
		} finally {
			clearTimeout(timer);
			child.kill("SIGTERM");
			const killTimer = setTimeout(() => child.kill("SIGKILL"), REQUEST_MS);
			try {
				await Promise.all([child.exited, output, stderr]);
			} finally {
				clearTimeout(killTimer);
			}
		}
		if (failure) {
			const message = failure instanceof Error ? failure.message : String(failure);
			throw new Error(`${message}\n${stdout}\n${await stderr}`, { cause: failure });
		}
	} finally {
		await fs.rm(scratch, { recursive: true, force: true });
	}
	console.log("  Office pane assets and secure WebSocket handshake verified");
}

if (import.meta.main) {
	const binary = process.argv[2];
	if (!binary) throw new Error("Usage: bun scripts/smoke-office-pane.ts /path/to/xcsh");
	await smokeOfficePane(path.resolve(binary));
}
