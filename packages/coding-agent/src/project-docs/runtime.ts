import { constants } from "node:fs";
import { access, chmod, cp, mkdir, readdir, readFile, realpath, rename, rm, stat } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import type { DocsRevision } from "./preview";
import manifest from "./release-manifest.json";
import { docsIdentity } from "./source";

const previewSite = "https://xcsh-docs.invalid";
const isWindows = process.platform === "win32";

export interface DocsRuntime {
	root: string;
	node: string;
	chromium: string;
}

export async function docsRuntime(): Promise<DocsRuntime> {
	const beside = dirname(process.execPath);
	const configured = process.env.XCSH_DOCS_RUNTIME;
	const roots =
		configured && isAbsolute(configured)
			? [configured]
			: [
					join(beside, "docs-runtime"),
					join(beside, "../libexec/docs-runtime"),
					join(beside, "../Resources/docs-runtime"),
				];
	for (const root of roots) {
		try {
			const node = join(root, isWindows ? "node.exe" : "node");
			const chromium = join(root, "chromium", isWindows ? "chrome-headless-shell.exe" : "chrome-headless-shell");
			await Promise.all([
				access(node, constants.X_OK),
				access(chromium, constants.X_OK),
				access(join(root, "builder", "entrypoint.sh")),
			]);
			const receipt = await Bun.file(join(root, "release-manifest.json")).json();
			if (
				receipt.target !== [process.platform, process.arch].join("-") ||
				receipt.builder?.source !== manifest.builder.source ||
				receipt.builder?.image !== manifest.builder.image ||
				receipt.node !== manifest.node ||
				receipt.chromium !== manifest.chromium
			)
				continue;
			return { root: await realpath(root), node, chromium };
		} catch {
			// Try the other package layout.
		}
	}
	throw new Error("The xcsh Docs runtime is unavailable in this installation.");
}

export const linuxDocsIsolation = [
	"--unshare-all",
	"--die-with-parent",
	"--new-session",
	"--ro-bind",
	"/usr",
	"/usr",
	"--ro-bind-try",
	"/lib",
	"/lib",
	"--ro-bind-try",
	"/lib64",
	"/lib64",
	"--ro-bind-try",
	"/bin",
	"/bin",
	"--ro-bind-try",
	"/etc/ld.so.cache",
	"/etc/ld.so.cache",
	"--ro-bind-try",
	"/etc/fonts",
	"/etc/fonts",
	"--dev",
	"/dev",
	"--proc",
	"/proc",
	"--tmpfs",
	"/tmp",
];

function environment(home: string, path: string): Record<string, string> {
	return { HOME: home, PATH: path, LANG: "C.UTF-8", TZ: "UTC", TMPDIR: home };
}

const dependencyCaches = [".vite", ".vite-temp", ".astro"];

function builderCommand(runtime: DocsRuntime, root: string): { command: string[]; env: Record<string, string> } {
	switch (process.platform) {
		case "linux":
			return {
				command: [
					"/usr/bin/bwrap",
					...linuxDocsIsolation,
					"--ro-bind",
					runtime.root,
					"/runtime",
					"--bind",
					root,
					"/work",
					"--ro-bind",
					join(runtime.root, "builder/node_modules"),
					"/work/app/node_modules",
					...dependencyCaches.flatMap(cache => ["--bind", join(root, cache), `/work/app/node_modules/${cache}`]),
					"--chdir",
					"/work/app",
					"--",
					"/bin/sh",
					"/work/app/entrypoint.sh",
				],
				env: {
					...environment("/tmp", "/runtime:/usr/bin:/bin"),
					CONTENT_DIR: "/work/input",
					OUTPUT_DIR: "/work/site",
				},
			};
		case "darwin": {
			const app = join(root, "app");
			const profile = `(version 1)
(deny default)
(allow process-exec process-fork sysctl-read mach-lookup)
(allow file-read* (subpath "/System") (subpath "/usr") (subpath "/bin") (subpath "/private/var/db/dyld")
  (subpath "/Library/Fonts") (subpath "/dev") (literal "/private/etc/localtime")
  (subpath ${JSON.stringify(runtime.root)}) (subpath ${JSON.stringify(root)}))
(allow file-write* (subpath ${JSON.stringify(root)}) (literal "/dev/null"))`;
			return {
				command: ["/usr/bin/sandbox-exec", "-p", profile, "/bin/sh", join(app, "entrypoint.sh")],
				env: {
					...environment(root, `${runtime.root}:/usr/bin:/bin`),
					CONTENT_DIR: join(root, "input"),
					OUTPUT_DIR: join(root, "site"),
				},
			};
		}
		default:
			throw new Error("Project Docs requires an isolated builder on this platform.");
	}
}

async function prepareBuilder(runtime: DocsRuntime, revision: DocsRevision): Promise<void> {
	const app = join(revision.root, "app");
	const input = revision.input;
	const docLocales = await readdir(input, { withFileTypes: true });
	const translations: string[] = [];
	for (const entry of docLocales) {
		if (!entry.isDirectory() || entry.name === "en") continue;
		try {
			new Intl.Locale(entry.name);
			if (
				/^[a-z]{2,3}(?:-[a-z0-9]{2,8})*$/i.test(entry.name) &&
				(
					await Promise.all(
						["index.md", "index.mdx"].map(file => Bun.file(join(input, entry.name, file)).exists()),
					)
				).some(Boolean)
			)
				translations.push(entry.name);
		} catch {
			// Asset directories need no locale registration.
		}
	}

	const localized = translations.length > 0 || revision.homepage.startsWith("en/");
	const extension = revision.homepage.endsWith(".mdx") ? "mdx" : "md";
	const selected = join(input, revision.homepage);
	const homepage = localized ? join(input, "en", `index.${extension}`) : join(input, `index.${extension}`);
	const bytes = await readFile(selected);
	// Astro accepts only one content entry for a given slug.
	for (const file of ["index.md", "index.mdx", "en/index.md", "en/index.mdx"]) {
		await rm(join(input, file), { force: true });
	}
	if (localized) {
		const english = join(input, "en");
		await mkdir(english, { recursive: true });
		for (const entry of docLocales) {
			if (entry.isFile() && /\.(?:md|mdx)$/i.test(entry.name) && !/^index\.mdx?$/u.test(entry.name)) {
				const destination = join(english, entry.name);
				if (await Bun.file(destination).exists()) await rm(join(input, entry.name));
				else await rename(join(input, entry.name), destination);
			} else if (entry.isDirectory() && entry.name !== "en" && !translations.includes(entry.name)) {
				await cp(join(input, entry.name), join(english, entry.name), { recursive: true, force: false });
			}
		}
		for (const locale of translations) {
			const directory = join(input, locale);
			if (await Bun.file(join(directory, "index.md")).exists())
				await rm(join(directory, "index.mdx"), { force: true });
		}
	}
	await Bun.write(homepage, bytes);
	const localeConfig = Object.fromEntries(
		["en", ...translations].map(tag => {
			const lang = new Intl.Locale(tag).toString();
			const label = new Intl.DisplayNames([lang], { type: "language" }).of(lang) ?? lang;
			return [tag, { label, lang }];
		}),
	);

	const builder = join(runtime.root, "builder");
	const dependencies = join(builder, "node_modules");
	await cp(builder, app, {
		recursive: true,
		verbatimSymlinks: true,
		filter: source => source !== dependencies,
	});
	if (process.platform === "linux") {
		await mkdir(join(app, "node_modules"));
		await Promise.all(dependencyCaches.map(cache => mkdir(join(revision.root, cache))));
	} else {
		await cp(dependencies, join(app, "node_modules"), {
			recursive: true,
			verbatimSymlinks: true,
			mode: constants.COPYFILE_FICLONE,
		});
	}
	await mkdir(join(app, "src/content/docs"), { recursive: true });
	await mkdir(join(revision.root, "site"));
	const entrypoint = await readFile(join(app, "entrypoint.sh"), "utf8");
	const appPath = process.platform === "linux" ? "/work/app" : app;
	const portable = entrypoint
		.replaceAll("/app", appPath)
		.replace("npm run build", "node ./node_modules/astro/bin/astro.mjs build");
	if (portable === entrypoint || portable.includes("npm run build"))
		throw new Error("Unsupported Docs builder entrypoint.");
	await Bun.write(join(app, "entrypoint.sh"), portable);
	await chmod(join(app, "entrypoint.sh"), 0o700);
	await Bun.write(
		join(app, "astro.config.mjs"),
		`import { createF5xcDocsConfig, f5xcDefaultLocales } from '@f5-sales-demo/docs-theme/config';
const detected = ${JSON.stringify(localeConfig)};
const locales = ${localized} ? Object.fromEntries(Object.entries(detected).map(([key, value]) => [key, f5xcDefaultLocales[key] ?? value])) : false;
export default createF5xcDocsConfig({ site: ${JSON.stringify(previewSite)}, locales, defaultLocale: 'en', federatedSearch: false });\n`,
	);
}

export async function buildDocs(revision: DocsRevision, signal: AbortSignal): Promise<void> {
	const runtime = await docsRuntime();
	const root = revision.root;
	await prepareBuilder(runtime, revision);
	const { command, env } = builderCommand(runtime, root);
	signal.throwIfAborted();
	const child = Bun.spawn(command, {
		cwd: join(root, "app"),
		env,
		stdin: "ignore",
		stdout: "ignore",
		stderr: "pipe",
		signal: AbortSignal.any([signal, AbortSignal.timeout(180_000)]),
		killSignal: "SIGKILL",
	});
	const reader = child.stderr.getReader();
	const decoder = new TextDecoder();
	let tail = "";
	try {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			tail = (tail + decoder.decode(value, { stream: true })).slice(-4096);
		}
	} finally {
		reader.releaseLock();
	}
	const code = await child.exited;
	signal.throwIfAborted();
	if (code !== 0) {
		const lines = tail.replace(/\x1b\[[0-9;]*m/g, "").split(/\r?\n/u);
		const reason = (
			lines.find(line => /unexpected|could not parse|\.mdx?:\d/i.test(line)) ??
			lines.find(line => /error|failed|invalid|not found/i.test(line))
		)?.replace(/[\p{Cc}\p{Cf}]/gu, " ");
		throw new Error(`Docs build failed${reason ? ` (${reason.trim().slice(0, 170)})` : ` (exit ${code}).`}`);
	}
	const site = join(root, "site");
	if (!(await stat(join(site, "llms.txt"))).size) throw new Error("The Docs build did not publish llms.txt.");
	// Starlight's text publication resolves local links against the configured site.
	// Keep those links within the published revision even though its loopback port is assigned later.
	const publications = await readdir(site, { recursive: true, withFileTypes: true });
	for (const file of publications) {
		if (!file.isFile() || !/\.(?:txt|md)$/u.test(file.name)) continue;
		const path = join(file.parentPath, file.name);
		const publication = await readFile(path, "utf8");
		const relativeLinks = publication.replaceAll(`${previewSite}/`, "/");
		if (relativeLinks !== publication) await Bun.write(path, relativeLinks);
	}
	if (!docsIdentity(join(site, "en")) && !(await Bun.file(join(site, "index.html")).exists()))
		throw new Error("The Docs build did not publish an English homepage.");
	await Promise.all(
		[join(root, "app"), revision.input, ...dependencyCaches.map(cache => join(root, cache))].map(directory =>
			rm(directory, { recursive: true, force: true }),
		),
	);
}
