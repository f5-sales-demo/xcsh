import { mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { parseKey, type SgrMouseEvent } from "@f5-sales-demo/pi-tui";
import puppeteer, { type Browser, type KeyInput, type Page } from "puppeteer-core";
import type { DocsRevision } from "./preview";
import { docsRuntime, linuxDocsIsolation } from "./runtime";
import { type DocsSite, serveDocs } from "./site";

export interface DocsFrameSize {
	width: number;
	height: number;
	dark: boolean;
}

// These names are resolved in Chromium when Puppeteer evaluates the callbacks.
interface PageElement {
	closest(selector: string): PageElement | null;
	getAttribute(name: string): string | null;
}
declare const document: {
	fonts: { ready: Promise<unknown> };
	documentElement: { dataset: Record<string, string> };
	elementFromPoint(x: number, y: number): PageElement | null;
	activeElement: PageElement | null;
};
declare const location: URL;
declare const window: {
	scrollTo(x: number, y: number): void;
	scrollX: number;
	scrollY: number;
};

interface Position {
	path: string;
	query: string;
	hash: string;
	x: number;
	y: number;
}

const keys: Record<string, KeyInput> = {
	up: "ArrowUp",
	down: "ArrowDown",
	left: "ArrowLeft",
	right: "ArrowRight",
	escape: "Escape",
	pageUp: "PageUp",
	pageDown: "PageDown",
	enter: "Enter",
	tab: "Tab",
	backspace: "Backspace",
	delete: "Delete",
	home: "Home",
	end: "End",
	space: "Space",
};
const modifiers: Record<string, KeyInput> = {
	ctrl: "Control",
	alt: "Alt",
	shift: "Shift",
	super: "Meta",
};

export class DocsBrowser {
	#pressedHref?: string;

	constructor(
		private readonly browser: Browser,
		private readonly page: Page,
		readonly site: DocsSite,
		private size: DocsFrameSize,
	) {}

	static async open(
		revision: DocsRevision,
		signal: AbortSignal,
		size: DocsFrameSize,
		previous?: DocsBrowser,
	): Promise<DocsBrowser> {
		const runtime = await docsRuntime();
		const site = await serveDocs(join(revision.root, "site"));
		let browser: Browser | undefined;
		try {
			const home = join(revision.root, "browser");
			await mkdir(home);
			const linux = process.platform === "linux";
			const chromeArgs = [
				"--disable-background-networking",
				"--disable-domain-reliability",
				"--disable-sync",
				"--no-pings",
				"--no-proxy-server",
				"--host-resolver-rules=MAP * ~NOTFOUND",
				"--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
			];
			browser = await puppeteer.launch({
				executablePath: linux ? "/usr/bin/bwrap" : runtime.chromium,
				headless: "shell",
				pipe: true,
				userDataDir: home,
				timeout: 15_000,
				protocolTimeout: 12_000,
				signal,
				env: {
					HOME: home,
					TMPDIR: home,
					XDG_CONFIG_HOME: home,
					XDG_CACHE_HOME: home,
					PATH: process.platform === "win32" ? process.env.PATH : "/usr/bin:/bin",
					SystemRoot: process.env.SystemRoot,
				},
				ignoreDefaultArgs: linux,
				args: linux
					? [
							...linuxDocsIsolation,
							"--ro-bind",
							dirname(runtime.chromium),
							"/chromium",
							"--bind",
							home,
							home,
							"--chdir",
							home,
							"--",
							"/chromium/chrome-headless-shell",
							// Bubblewrap supplies the process, filesystem and network namespaces.
							...(await puppeteer.defaultArgs({
								headless: "shell",
								userDataDir: home,
								args: ["--no-sandbox", ...chromeArgs],
							})),
						]
					: chromeArgs,
			});
			const page = (await browser.pages())[0] ?? (await browser.newPage());
			await page.setBypassServiceWorker(true);
			await page.setRequestInterception(true);
			page.on("request", request => {
				void (async () => {
					const url = new URL(request.url());
					if (url.origin === site.origin) {
						const response = await fetch(url, {
							headers: site.headers,
							method: request.method(),
							redirect: "error",
						});
						const body = Buffer.from(await response.arrayBuffer());
						await request.respond({
							status: response.status,
							headers: Object.fromEntries(response.headers),
							body,
						});
					} else if (url.protocol === "data:" || url.protocol === "blob:") {
						await request.continue();
					} else {
						await request.abort();
					}
				})().catch(() => void request.abort().catch(() => {}));
			});
			page.on("popup", popup => void popup?.close().catch(() => {}));
			await page.setViewport({ width: size.width, height: size.height });
			await page.emulateMediaFeatures([{ name: "prefers-color-scheme", value: size.dark ? "dark" : "light" }]);
			await page.evaluateOnNewDocument(() => {
				localStorage.removeItem("starlight-theme");
			});
			const old = await previous?.position().catch(() => undefined);
			const english = (await site.hasRoute("/en/")) ? "/en/" : "/";
			const locale = old?.path.match(/^\/([a-z]{2,3}(?:-[a-z0-9]{2,8})*)\//i)?.[1];
			let requested: string | undefined;
			if (revision.page) {
				const slug = revision.page
					.replace(/\.mdx?$/iu, "")
					.replace(/(?:^|\/)index$/iu, "/")
					.replace(/\/+/gu, "/")
					.toLowerCase();
				const direct = `/${slug.replace(/^\//u, "").replace(/\/?$/u, "/")}`;
				const englishRoute = `/en${direct}`;
				requested = (await site.hasRoute(direct))
					? direct
					: (await site.hasRoute(englishRoute))
						? englishRoute
						: undefined;
				if (!requested) throw new Error(`The Docs build did not publish ${revision.page}.`);
			}
			const retained =
				old && (!requested || old.path === requested) && (await site.hasRoute(old.path)) ? old : undefined;
			const path = retained
				? retained.path + retained.query + retained.hash
				: (requested ?? (locale && (await site.hasRoute(`/${locale}/`)) ? `/${locale}/` : english));
			const response = await page.goto(site.origin + path, { waitUntil: "load", timeout: 12_000 });
			if (!response?.ok()) throw new Error("The built Docs homepage could not be loaded.");
			await page.evaluate(async position => {
				await document.fonts.ready;
				if (position) window.scrollTo(position.x, position.y);
			}, retained);
			signal.throwIfAborted();
			return new DocsBrowser(browser, page, site, size);
		} catch (error) {
			try {
				await browser?.close();
			} finally {
				await site.close();
			}
			throw error;
		}
	}

	position(): Promise<Position> {
		return this.page.evaluate(() => ({
			path: location.pathname,
			query: location.search,
			hash: location.hash,
			x: window.scrollX,
			y: window.scrollY,
		}));
	}

	async frame(size: DocsFrameSize): Promise<string> {
		if (size.width !== this.size.width || size.height !== this.size.height)
			await this.page.setViewport({ width: size.width, height: size.height });
		if (size.dark !== this.size.dark) {
			const value = size.dark ? "dark" : "light";
			await this.page.emulateMediaFeatures([{ name: "prefers-color-scheme", value }]);
			await this.page.evaluate(mode => {
				localStorage.removeItem("starlight-theme");
				document.documentElement.dataset.theme = mode;
			}, value);
		}
		this.size = size;
		return this.page.screenshot({ encoding: "base64", captureBeyondViewport: false });
	}

	async mouse(event: SgrMouseEvent, x: number, y: number): Promise<string | undefined> {
		await this.page.mouse.move(Math.max(0, x), Math.max(0, y));
		if (event.wheel !== null) {
			await this.page.mouse.wheel({ deltaY: event.wheel * 96 });
		} else if (event.release && (event.button & 3) === 0) {
			const url = x < 0 || y < 0 ? undefined : await this.#externalLink({ x, y });
			const activated = url === this.#pressedHref;
			this.#pressedHref = undefined;
			await this.page.mouse.up();
			if (activated) return url;
		} else if (event.leftClick) {
			this.#pressedHref = await this.#externalLink({ x, y });
			await this.page.mouse.down();
		}
	}

	async key(data: string): Promise<string | undefined> {
		const pasted = /^\x1b\[200~([\s\S]*)\x1b\[201~$/u.exec(data);
		if (pasted) {
			await this.page.keyboard.sendCharacter(pasted[1]);
			return;
		}
		const parsed = parseKey(data);
		if (!parsed && /^[^\p{Cc}]+$/u.test(data)) {
			await this.page.keyboard.sendCharacter(data);
			return;
		}
		const parts = parsed?.split("+") ?? [];
		const last = parts.pop();
		if (!last) return;
		const key = keys[last] ?? (/^[a-z\d\p{P}\p{S}]$/u.test(last) ? (last as KeyInput) : undefined);
		if (!key) return;
		const url = key === "Enter" && !parts.length ? await this.#externalLink() : undefined;
		const held: KeyInput[] = [];
		try {
			for (const part of parts) {
				const modifier = modifiers[part];
				if (!modifier) return;
				await this.page.keyboard.down(modifier);
				held.push(modifier);
			}
			await this.page.keyboard.press(key);
		} finally {
			for (const key of held.reverse()) await this.page.keyboard.up(key);
		}
		return url;
	}

	async #externalLink(point?: { x: number; y: number }): Promise<string | undefined> {
		return this.page.evaluate(position => {
			const element = position ? document.elementFromPoint(position.x, position.y) : document.activeElement;
			const anchor = element?.closest("a[href]");
			if (!anchor) return;
			const target = new URL(anchor.getAttribute("href")!, location.href);
			if (target.origin !== location.origin && (target.protocol === "https:" || target.protocol === "http:"))
				return target.href;
		}, point);
	}

	async close(): Promise<void> {
		try {
			await this.browser.close();
		} finally {
			await this.site.close();
		}
	}
}
