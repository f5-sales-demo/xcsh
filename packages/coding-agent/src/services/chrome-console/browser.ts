import { type ChildProcess, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { postmortem } from "@f5-sales-demo/pi-utils";
import type { Browser, Page } from "puppeteer-core";
import { locateChrome } from "../../browser/chrome-locate";
import type { ConsoleProxy } from "./proxy";
import { SESSION_COOKIE } from "./routes";

export type ConsoleDisplay = "isolated" | "xorg" | "wayland" | "macos";

const defaultDisplay: ConsoleDisplay = process.platform === "darwin" ? "macos" : "isolated";

export function chromeConsoleRequirements(display: ConsoleDisplay = defaultDisplay): string[] {
	if (process.platform !== "linux" && process.platform !== "darwin") {
		return ["Chrome Console requires Linux or macOS."];
	}
	if (process.platform === "darwin" && display !== "macos") {
		return ["Use the native macOS desktop for Chrome Console."];
	}
	if (process.platform === "linux" && display === "macos") {
		return ["Use isolated, xorg, or wayland display mode on Linux."];
	}
	const missing: string[] = [];
	if (!locateChrome()) missing.push("Install Google Chrome.");
	if (display === "isolated" && (!Bun.which("Xvfb") || !Bun.which("xauth"))) missing.push("Install xvfb and xauth.");
	if (display === "xorg" && !process.env.DISPLAY) missing.push("Start xcsh in a desktop session with DISPLAY set.");
	if (display === "wayland" && (!process.env.WAYLAND_DISPLAY || !process.env.XDG_RUNTIME_DIR)) {
		missing.push("Start xcsh in a Wayland session with WAYLAND_DISPLAY and XDG_RUNTIME_DIR set.");
	}
	return missing;
}

/** Chrome and Xvfb inherit display and OS settings. The xcsh environment stays in the parent. */
function browserEnvironment(): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = {};
	for (const name of [
		"PATH",
		"HOME",
		"USER",
		"LOGNAME",
		"TMPDIR",
		"LANG",
		"LC_ALL",
		"DISPLAY",
		"XAUTHORITY",
		"WAYLAND_DISPLAY",
		"XDG_RUNTIME_DIR",
		"DBUS_SESSION_BUS_ADDRESS",
	]) {
		if (process.env[name] !== undefined) env[name] = process.env[name];
	}
	return env;
}

function exited(child: ChildProcess): Promise<void> {
	return new Promise(resolve => {
		child.once("exit", () => resolve());
		child.once("error", () => resolve());
	});
}

async function stop(child: ChildProcess, done: Promise<void>): Promise<void> {
	child.kill();
	await Promise.race([done, delay(2000, undefined, { ref: false })]);
	if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
	await done;
}

async function startDisplay(dir: string, env: NodeJS.ProcessEnv, signal: AbortSignal): Promise<() => Promise<void>> {
	const auth = join(dir, "Xauthority");
	const cookie = randomBytes(16).toString("hex");
	await writeFile(auth, "", { mode: 0o600 });
	// FamilyWild and an empty display number match the display that Xvfb reserves via -displayfd.
	const xauth = Bun.spawn([Bun.which("xauth")!, "-f", auth, "nmerge", "-"], {
		env,
		stdin: Buffer.from(`ffff 0000 0000 0012 4d49542d4d414749432d434f4f4b49452d31 0010 ${cookie}\n`),
		stdout: "ignore",
		stderr: "ignore",
	});
	if ((await xauth.exited) !== 0) throw new Error("Could not create private Xvfb authorization.");
	signal.throwIfAborted();
	const xvfb = spawn(
		Bun.which("Xvfb")!,
		["-displayfd", "1", "-auth", auth, "-nolisten", "tcp", "-screen", "0", "1280x850x24"],
		{
			env,
			stdio: ["ignore", "pipe", "ignore"],
		},
	);
	const done = exited(xvfb);
	const terminate = () => {
		xvfb.kill();
	};
	process.once("exit", terminate);
	void done.then(() => process.off("exit", terminate));
	try {
		const deadline = AbortSignal.any([signal, AbortSignal.timeout(10_000)]);
		const number = await new Promise<string>((resolve, reject) => {
			const interrupted = () => reject(deadline.reason);
			deadline.addEventListener("abort", interrupted, { once: true });
			let output = "";
			xvfb.stdout!.on("data", chunk => {
				output += chunk;
				if (/^\d+\n$/.test(output)) resolve(output.trim());
				else if (output.length > 12) reject(new Error("Unexpected Xvfb display response."));
			});
			void done.then(() => reject(new Error("Xvfb exited before the display was ready.")));
		});
		env.DISPLAY = `:${number}`;
		env.XAUTHORITY = auth;
		delete env.WAYLAND_DISPLAY;
		return () => stop(xvfb, done);
	} catch (error) {
		await stop(xvfb, done);
		throw error;
	}
}

export interface ConsoleBrowser {
	page: Page;
	version: string;
	display: ConsoleDisplay;
	close(): Promise<void>;
}

export async function launchConsoleBrowser(options: {
	signal: AbortSignal;
	display?: ConsoleDisplay;
	proxy?: ConsoleProxy;
	diagnostics?: { fixtureOrigin?: string; verificationOrigin?: string };
	onClosed?: () => void;
}): Promise<ConsoleBrowser> {
	const display = options.display ?? defaultDisplay;
	const missing = chromeConsoleRequirements(display);
	if (missing.length) throw new Error(missing.join(" "));
	const executablePath = locateChrome()?.path;
	if (!executablePath) throw new Error("Install Google Chrome.");
	const { proxy } = options;
	const owner = new AbortController();
	const signal = AbortSignal.any([options.signal, owner.signal]);
	signal.throwIfAborted();
	const env = browserEnvironment();
	const dir = await mkdtemp(join(tmpdir(), options.diagnostics ? "xcsh-chrome-diagnostics-" : "xcsh-chrome-console-"));
	let socketDir: string | undefined;
	let browser: Browser | undefined;
	let stopDisplay: (() => Promise<void>) | undefined;
	let denyProxy: ReturnType<typeof Bun.serve> | undefined;
	let closing: Promise<void> | undefined;
	const settled = Promise.withResolvers<void>();
	const unregister = postmortem.register("chrome-console-browser", async reason => {
		owner.abort();
		if (reason === postmortem.Reason.EXIT) {
			browser?.process()?.kill();
			return;
		}
		await settled.promise;
		await close();
	});
	const close = () =>
		(closing ??= (async () => {
			await browser?.close().catch(() => {});
			const stopped = await Promise.allSettled([denyProxy?.stop(true), stopDisplay?.()]);
			unregister();
			const removed = await Promise.allSettled([
				rm(dir, { recursive: true, force: true, maxRetries: 3 }),
				socketDir ? rm(socketDir, { recursive: true, force: true, maxRetries: 3 }) : undefined,
			]);
			const failure = [...stopped, ...removed].find(result => result.status === "rejected");
			if (failure) throw failure.reason;
		})());
	try {
		if (process.platform === "linux") {
			// Leave room for Chrome's singleton socket suffix within the Unix socket limit.
			const root = Buffer.byteLength(tmpdir()) <= 48 ? tmpdir() : "/tmp";
			socketDir = await mkdtemp(join(root, "xcsh-c-"));
			env.TMPDIR = socketDir;
		}
		if (display === "isolated") stopDisplay = await startDisplay(dir, env, signal);
		signal.throwIfAborted();
		// Puppeteer Core accepts the discovered executable without loading project configuration.
		const { default: puppeteer } = await import("puppeteer-core");
		const proxyUrl = proxy ? new URL(proxy.origin) : undefined;
		const fixtureOrigin = options.diagnostics?.fixtureOrigin;
		const verificationOrigin = options.diagnostics?.verificationOrigin;
		if (verificationOrigin) {
			denyProxy = Bun.serve({
				hostname: "127.0.0.1",
				port: 0,
				fetch: () => new Response(null, { status: 403 }),
			});
		}
		const allowed =
			proxyUrl ??
			(fixtureOrigin || verificationOrigin ? new URL((fixtureOrigin ?? verificationOrigin)!) : undefined);
		const restricted = !options.diagnostics || allowed !== undefined;
		const bypass = allowed
			? `${allowed.protocol}//${allowed.hostname}:${allowed.port || (allowed.protocol === "https:" ? "443" : "80")}`
			: undefined;
		const args = [
			"--app=about:blank",
			"--disable-extensions",
			"--disable-quic",
			"--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
		];
		if (restricted) {
			args.push(
				`--host-resolver-rules=MAP * ~NOTFOUND${allowed ? `, EXCLUDE ${allowed.hostname}` : ""}`,
				`--proxy-server=http://127.0.0.1:${proxyUrl?.port ?? denyProxy?.port ?? "1"}`,
				`--proxy-bypass-list=<-loopback>${bypass ? `;${bypass}` : ""}`,
			);
		}
		if (display === "wayland") args.push("--ozone-platform=wayland");
		if (display === "xorg" || display === "isolated") args.push("--ozone-platform=x11");
		browser = await puppeteer.launch({
			executablePath,
			env,
			args,
			headless: false,
			pipe: true,
			signal,
			userDataDir: join(dir, "profile"),
			defaultViewport: null,
			timeout: 15_000,
			protocolTimeout: 15_000,
			ignoreDefaultArgs: ["--disable-popup-blocking"],
			handleSIGINT: false,
			handleSIGTERM: false,
			handleSIGHUP: false,
		});
		signal.throwIfAborted();
		const [page, ...otherPages] = await browser.pages();
		if (!page) throw new Error("Chrome did not create a Console window.");
		await Promise.all(otherPages.map(other => other.close()));
		if (!options.diagnostics) {
			await page.setBypassServiceWorker(true);
			await page.setCacheEnabled(false);
			await page.setRequestInterception(true);
			page.on("request", request => {
				const url = request.url();
				const allowed =
					url === "about:blank" || (proxyUrl && URL.canParse(url) && new URL(url).origin === proxyUrl.origin);
				void (allowed ? request.continue() : request.abort("blockedbyclient")).catch(() => {});
			});
		}
		browser.on("targetcreated", target => {
			if (target.type() === "page")
				void target
					.page()
					.then(other => other?.close())
					.catch(() => {});
		});
		if (proxy) {
			await browser.defaultBrowserContext().setCookie({
				name: SESSION_COOKIE,
				value: proxy.cookie,
				domain: proxyUrl!.hostname,
				path: "/",
				httpOnly: true,
				sameSite: "Strict",
				expires: proxy.expires,
			});
		}
		const closed = () => {
			options.onClosed?.();
			void close().catch(() => {});
		};
		page.once("close", closed);
		browser.once("disconnected", closed);
		return { page, close, display, version: options.diagnostics ? await browser.version() : "" };
	} catch (error) {
		await close();
		if (signal.aborted) signal.throwIfAborted();
		throw new Error(
			`Could not launch sandboxed Chrome in ${display} mode. Check Chrome and display setup with xcsh plugin status chrome.`,
			{ cause: error },
		);
	} finally {
		settled.resolve();
	}
}

export const chromeConsoleHost = Object.freeze({
	requirements: chromeConsoleRequirements,
	async verify(signal = new AbortController().signal): Promise<void> {
		const browser = await launchConsoleBrowser({ signal });
		try {
			signal.throwIfAborted();
			await browser.page.title();
		} finally {
			await browser.close();
		}
	},
});
