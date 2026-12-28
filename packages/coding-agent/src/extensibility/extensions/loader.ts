/**
 * Extension loader - loads TypeScript extension modules using native Bun import.
 */
import type * as fs1 from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { ThinkingLevel } from "@f5-sales-demo/pi-agent-core";
import type { ImageContent, Model, TextContent } from "@f5-sales-demo/pi-ai";
import type { KeyId } from "@f5-sales-demo/pi-tui";
import { hasFsCode, isEacces, isEnoent, logger } from "@f5-sales-demo/pi-utils";
import type { TSchema } from "@sinclair/typebox";
import * as TypeBox from "@sinclair/typebox";
import { type ExtensionModule, extensionModuleCapability } from "../../capability/extension-module";
import { clearCache as clearCapabilityFsCache } from "../../capability/fs";
import { loadCapability } from "../../discovery";
import {
	clearXcshPluginRootsCache,
	getExtensionNameFromPath,
	getPreloadedPluginRoots,
	preloadPluginRoots,
} from "../../discovery/helpers";
import type { ExecOptions } from "../../exec/exec";
import { execCommand } from "../../exec/exec";
import { host } from "../../host/host";
import { software } from "../../host/software";
import { integrationRegistry } from "../../integrations/registry";
import type { IntegrationDefinition, IntegrationHandle } from "../../integrations/types";
import { personProfileService } from "../../person-profile/service";
import { chromeConsoleHost } from "../../services/chrome-console/browser";
import type { CustomMessage } from "../../session/messages";
import { EventBus } from "../../utils/event-bus";
import { getAllPluginExtensionPaths } from "../plugins/loader";
import { assertRuntimeRequirement } from "../plugins/marketplace/runtime";
import { presentation } from "../presentation";
import { resolvePath } from "../utils";
import herdrReporter from "./bundled/herdr-reporter";
import herdrTerminal from "./bundled/herdr-terminal";
import nativeLifecycleControl from "./bundled/native-lifecycle-control";
import sandboxGuard from "./bundled/sandbox-guard";
import type {
	Extension,
	ExtensionAPI,
	ExtensionContext,
	ExtensionFactory,
	ExtensionRuntime as IExtensionRuntime,
	LoadExtensionsResult,
	MessageRenderer,
	RegisteredCommand,
	RegisteredToolAdvisory,
	ToolAdvisoryRegistration,
	ToolDefinition,
} from "./types";

type HandlerFn = (...args: unknown[]) => Promise<unknown>;

export class ExtensionRuntimeNotInitializedError extends Error {
	constructor() {
		super("Extension runtime not initialized. Action methods cannot be called during extension loading.");
	}
}

/**
 * Extension runtime with throwing stubs for action methods.
 * These are replaced with real implementations during initialization.
 */
export class ExtensionRuntime implements IExtensionRuntime {
	flagValues = new Map<string, boolean | string>();
	pendingProviderRegistrations: Array<{ name: string; config: import("./types").ProviderConfig; sourceId: string }> =
		[];

	sendMessage(): void {
		throw new ExtensionRuntimeNotInitializedError();
	}

	sendUserMessage(): void {
		throw new ExtensionRuntimeNotInitializedError();
	}

	appendEntry(): void {
		throw new ExtensionRuntimeNotInitializedError();
	}

	setLabel(): void {
		throw new ExtensionRuntimeNotInitializedError();
	}

	getActiveTools(): string[] {
		throw new ExtensionRuntimeNotInitializedError();
	}

	getAllTools(): string[] {
		throw new ExtensionRuntimeNotInitializedError();
	}

	setActiveTools(): Promise<void> {
		throw new ExtensionRuntimeNotInitializedError();
	}

	getCommands(): never {
		throw new ExtensionRuntimeNotInitializedError();
	}

	setModel(): Promise<boolean> {
		throw new ExtensionRuntimeNotInitializedError();
	}

	getThinkingLevel(): ThinkingLevel {
		throw new ExtensionRuntimeNotInitializedError();
	}

	setThinkingLevel(): void {
		throw new ExtensionRuntimeNotInitializedError();
	}

	getSessionName(): string | undefined {
		throw new ExtensionRuntimeNotInitializedError();
	}

	setSessionName(): Promise<void> {
		throw new ExtensionRuntimeNotInitializedError();
	}
}

/**
 * ExtensionAPI implementation for an extension.
 * Registration methods write to the extension object.
 * Action methods delegate to the shared runtime.
 */
class ConcreteExtensionAPI implements ExtensionAPI, IExtensionRuntime {
	readonly logger = logger;
	readonly typebox = TypeBox;
	readonly presentation = presentation;
	readonly flagValues = new Map<string, boolean | string>();
	readonly pendingProviderRegistrations: Array<{
		name: string;
		config: import("./types").ProviderConfig;
		sourceId: string;
	}> = [];
	readonly host = host;
	readonly software = software;
	readonly chromeConsoleHost = chromeConsoleHost;
	readonly chromeDiagnosticsAvailable = true as const;
	readonly personProfile: ExtensionAPI["personProfile"];
	readonly integrations: ExtensionAPI["integrations"];
	readonly advisories: ExtensionAPI["advisories"];

	constructor(
		public readonly pi: typeof import("@f5-sales-demo/xcsh"),
		private readonly extension: Extension,
		private readonly runtime: IExtensionRuntime,
		private readonly cwd: string,
		public readonly events: EventBus,
	) {
		const registrant = extension.resolvedPath;
		integrationRegistry.unregisterOwner(registrant);
		personProfileService.unregisterProfileCollectorsByRegistrant(registrant);
		this.personProfile = Object.freeze({
			get: () => personProfileService.get(),
			registerCollector: collector => {
				if (!collector || typeof collector.collect !== "function")
					throw new Error("Invalid person profile collector");
				personProfileService.registerProfileCollector(collector, registrant);
			},
			unregisterCollector: (id: string) => personProfileService.unregisterProfileCollector(id, registrant),
		});
		this.integrations = Object.freeze({
			register: <T>(definition: IntegrationDefinition<T>): IntegrationHandle<T> => {
				const handle = integrationRegistry.register(registrant, definition);
				extension.integrations.set(definition.id, handle as IntegrationHandle<unknown>);
				if (definition.profile) {
					const profile = definition.profile;
					personProfileService.registerProfileCollector(
						{
							id: definition.id,
							name: definition.name,
							dependsOn: definition.dependencies,
							available: async () => true,
							collect: async signal => {
								const snapshot = await handle.get(signal);
								const reason =
									snapshot.reason === "unsupported_host"
										? "dependency_missing"
										: snapshot.reason === "invalid_configuration"
											? "invalid_response"
											: snapshot.reason;
								if (snapshot.state !== "ready" || snapshot.value === undefined)
									return {
										facts: {},
										observations: [],
										sourceState: {
											state: snapshot.state,
											...(reason ? { reason } : {}),
											...(snapshot.retryAt ? { retryAt: new Date(snapshot.retryAt).toISOString() } : {}),
										},
									};
								return { ...profile(snapshot.value), sourceState: { state: snapshot.state } };
							},
						},
						registrant,
					);
				}
				return handle;
			},
			unregister: (id: string): boolean => {
				const removed = integrationRegistry.unregister(registrant, id);
				if (!removed) return false;
				extension.integrations.delete(id);
				personProfileService.unregisterProfileCollector(id, registrant);
				return true;
			},
		});
		this.advisories = Object.freeze({
			register: (registration: ToolAdvisoryRegistration): (() => void) => {
				if (!registration || typeof registration.id !== "string" || registration.id.trim() === "") {
					throw new Error("Advisory registration requires a non-empty id");
				}
				if (!Array.isArray(registration.capabilities) || registration.capabilities.length === 0) {
					throw new Error(`Advisory '${registration.id}' requires at least one exact capability`);
				}
				if (
					registration.capabilities.some(capability => typeof capability !== "string" || capability.trim() === "")
				) {
					throw new Error(`Advisory '${registration.id}' contains an invalid capability`);
				}
				if (typeof registration.match !== "function") {
					throw new Error(`Advisory '${registration.id}' requires a matcher`);
				}
				const value: RegisteredToolAdvisory = {
					...registration,
					capabilities: [...new Set(registration.capabilities)],
					owner: this.extension.resolvedPath,
				};
				this.extension.advisories.set(registration.id, value);
				return () => {
					if (this.extension.advisories.get(registration.id) === value) {
						this.extension.advisories.delete(registration.id);
					}
				};
			},
			unregister: (id: string): boolean => this.extension.advisories.delete(id),
		});
	}

	on<F extends HandlerFn>(event: string, handler: F): void {
		const list = this.extension.handlers.get(event) ?? [];
		list.push(handler);
		this.extension.handlers.set(event, list);
	}

	registerTool<TParams extends TSchema = TSchema, TDetails = unknown>(tool: ToolDefinition<TParams, TDetails>): void {
		this.extension.tools.set(tool.name, {
			definition: tool,
			extensionPath: this.extension.path,
		});
	}

	registerCommand(
		name: string,
		options: {
			description?: string;
			getArgumentCompletions?: RegisteredCommand["getArgumentCompletions"];
			handler: RegisteredCommand["handler"];
		},
	): void {
		this.extension.commands.set(name, { name, ...options });
	}

	setLabel(label: string): void {
		this.extension.label = label;
	}

	registerShortcut(
		shortcut: KeyId,
		options: {
			description?: string;
			handler: (ctx: ExtensionContext) => Promise<void> | void;
		},
	): void {
		this.extension.shortcuts.set(shortcut, { shortcut, extensionPath: this.extension.path, ...options });
	}

	registerFlag(
		name: string,
		options: { description?: string; type: "boolean" | "string"; default?: boolean | string },
	): void {
		this.extension.flags.set(name, { name, extensionPath: this.extension.path, ...options });
		if (options.default !== undefined) {
			this.runtime.flagValues.set(name, options.default);
		}
	}

	registerMessageRenderer<T>(customType: string, renderer: MessageRenderer<T>): void {
		this.extension.messageRenderers.set(customType, renderer as MessageRenderer);
	}

	getFlag(name: string): boolean | string | undefined {
		if (!this.extension.flags.has(name)) return undefined;
		return this.runtime.flagValues.get(name);
	}

	sendMessage<T = unknown>(
		message: Pick<CustomMessage<T>, "customType" | "content" | "display" | "details" | "attribution">,
		options?: { triggerTurn?: boolean; deliverAs?: "steer" | "followUp" | "nextTurn" },
	): void {
		this.runtime.sendMessage(message, options);
	}

	sendUserMessage(
		content: string | (TextContent | ImageContent)[],
		options?: { deliverAs?: "steer" | "followUp" },
	): void {
		this.runtime.sendUserMessage(content, options);
	}

	appendEntry(customType: string, data?: unknown): void {
		this.runtime.appendEntry(customType, data);
	}

	exec(command: string, args: string[], options?: ExecOptions) {
		return execCommand(host.findExecutable(command) ?? command, args, options?.cwd ?? this.cwd, options);
	}

	getActiveTools(): string[] {
		return this.runtime.getActiveTools();
	}

	getAllTools(): string[] {
		return this.runtime.getAllTools();
	}

	setActiveTools(toolNames: string[]): Promise<void> {
		return this.runtime.setActiveTools(toolNames);
	}

	getCommands() {
		return this.runtime.getCommands();
	}

	setModel(model: Model): Promise<boolean> {
		return this.runtime.setModel(model);
	}
	setModelFamily(family: Parameters<ExtensionAPI["setModelFamily"]>[0]): Promise<void> {
		if (!this.runtime.setModelFamily) throw new Error("Model family selection is unavailable.");
		return this.runtime.setModelFamily(family);
	}

	getThinkingLevel(): ThinkingLevel | undefined {
		return this.runtime.getThinkingLevel();
	}

	setThinkingLevel(level: ThinkingLevel, persist?: boolean): void {
		this.runtime.setThinkingLevel(level, persist);
	}

	getSessionName(): string | undefined {
		return this.runtime.getSessionName();
	}

	setSessionName(name: string): Promise<void> {
		return this.runtime.setSessionName(name);
	}

	registerProvider(name: string, config: import("./types").ProviderConfig): void {
		this.runtime.pendingProviderRegistrations.push({ name, config, sourceId: this.extension.path });
	}
}

/**
 * Create an Extension object with empty collections.
 */
function createExtension(extensionPath: string, resolvedPath: string): Extension {
	return {
		path: extensionPath,
		resolvedPath,
		handlers: new Map(),
		tools: new Map(),
		messageRenderers: new Map(),
		commands: new Map(),
		flags: new Map(),
		shortcuts: new Map(),
		integrations: new Map(),
		advisories: new Map(),
	};
}

async function loadExtension(
	extensionPath: string,
	cwd: string,
	eventBus: EventBus,
	runtime: IExtensionRuntime,
): Promise<{ extension: Extension | null; error: string | null }> {
	const resolvedPath = resolvePath(extensionPath, cwd);

	try {
		const module = await logger.time("ext:loadModule", () => import(resolvedPath));
		const factory = (module.default ?? module) as ExtensionFactory;

		if (typeof factory !== "function") {
			return {
				extension: null,
				error: `Extension does not export a valid factory function: ${extensionPath}`,
			};
		}

		const extension = createExtension(extensionPath, resolvedPath);
		const api = new ConcreteExtensionAPI(
			await logger.time("ext:barrelImport", () => import("@f5-sales-demo/xcsh")),
			extension,
			runtime,
			cwd,
			eventBus,
		);
		await factory(api);

		return { extension, error: null };
	} catch (err) {
		integrationRegistry.unregisterOwner(resolvedPath);
		personProfileService.unregisterProfileCollectorsByRegistrant(resolvedPath);
		const message = err instanceof Error ? err.message : String(err);
		return { extension: null, error: `Failed to load extension: ${message}` };
	}
}

/**
 * Create an Extension from an inline factory function.
 */
export async function loadExtensionFromFactory(
	factory: ExtensionFactory,
	cwd: string,
	eventBus: EventBus,
	runtime: IExtensionRuntime,
	name = "<inline>",
): Promise<Extension> {
	const extension = createExtension(name, name);
	const api = new ConcreteExtensionAPI(
		await logger.time("ext:barrelImport", () => import("@f5-sales-demo/xcsh")),
		extension,
		runtime,
		cwd,
		eventBus,
	);
	await factory(api);
	return extension;
}

/**
 * Load extensions from paths.
 *
 * `bundledExtensionNames` opts specific bundled extensions (e.g. `["sandbox-guard"]`)
 * into a session that has otherwise disabled discovery — the headless bridges use
 * this to keep the CLI's filesystem safety net without paying for full discovery.
 */
export async function loadExtensions(
	paths: string[],
	cwd: string,
	eventBus?: EventBus,
	bundledExtensionNames: readonly string[] = [],
): Promise<LoadExtensionsResult> {
	const extensions: Extension[] = [];
	const errors: Array<{ path: string; error: string }> = [];
	const resolvedEventBus = eventBus ?? new EventBus();
	const runtime = new ExtensionRuntime();

	for (const extPath of paths) {
		const { extension, error } = await loadExtension(extPath, cwd, resolvedEventBus, runtime);

		if (error) {
			errors.push({ path: extPath, error });
			continue;
		}

		if (extension) {
			extensions.push(extension);
		}
	}

	const result: LoadExtensionsResult = { extensions, errors, runtime };

	if (bundledExtensionNames.length > 0) {
		const allow = new Set(bundledExtensionNames);
		await loadBundledExtensions(result, cwd, resolvedEventBus, name => !allow.has(name));
	}

	return result;
}

interface ExtensionManifest {
	extensions?: string[];
	themes?: string[];
	skills?: string[];
}

async function readExtensionManifest(packageJsonPath: string): Promise<ExtensionManifest | null> {
	try {
		const pkg = (await Bun.file(packageJsonPath).json()) as {
			xcsh?: ExtensionManifest;
			omp?: ExtensionManifest;
			pi?: ExtensionManifest;
		};
		const manifest = pkg.xcsh ?? pkg.omp ?? pkg.pi;
		if (manifest && typeof manifest === "object") {
			return manifest;
		}
		return null;
	} catch (error) {
		if (isEnoent(error) || isEacces(error) || hasFsCode(error, "EPERM")) {
			return null;
		}
		logger.warn("Failed to read extension manifest", { path: packageJsonPath, error: String(error) });
		return null;
	}
}

function isExtensionFile(name: string): boolean {
	return name.endsWith(".ts") || name.endsWith(".js");
}

/**
 * Resolve extension entry points from a directory.
 */
async function resolveExtensionEntries(dir: string): Promise<string[] | null> {
	const packageJsonPath = path.join(dir, "package.json");
	const manifest = await readExtensionManifest(packageJsonPath);
	if (manifest?.extensions?.length) {
		const entries: string[] = [];
		for (const extPath of manifest.extensions) {
			const resolvedExtPath = path.resolve(dir, extPath);
			try {
				await fs.stat(resolvedExtPath);
				entries.push(resolvedExtPath);
			} catch (err) {
				if (isEnoent(err) || isEacces(err) || hasFsCode(err, "EPERM")) continue;
				throw err;
			}
		}
		if (entries.length > 0) {
			return entries;
		}
	}

	const indexTs = path.join(dir, "index.ts");
	const indexJs = path.join(dir, "index.js");
	try {
		await fs.stat(indexTs);
		return [indexTs];
	} catch (err) {
		if (isEnoent(err) || isEacces(err) || hasFsCode(err, "EPERM")) {
			// Ignore
		} else {
			throw err;
		}
	}
	try {
		await fs.stat(indexJs);
		return [indexJs];
	} catch (err) {
		if (isEnoent(err) || isEacces(err) || hasFsCode(err, "EPERM")) {
			// Ignore
		} else {
			throw err;
		}
	}

	return null;
}

/**
 * Discover extensions in a directory.
 *
 * Discovery rules:
 * 1. Direct files: `extensions/*.ts` or `*.js` → load
 * 2. Subdirectory with index: `extensions/<ext>/index.ts` or `index.js` → load
 * 3. Subdirectory with package.json: `extensions/<ext>/package.json` with "xcsh"/"omp"/"pi" field → load declared paths
 *
 * No recursion beyond one level. Complex packages must use package.json manifest.
 */
async function discoverExtensionsInDir(dir: string): Promise<string[]> {
	const discovered: string[] = [];

	// First check if this directory itself has explicit extension entries (package.json or index)
	const rootEntries = await resolveExtensionEntries(dir);
	if (rootEntries) {
		return rootEntries;
	}

	// Otherwise, discover extensions from directory contents
	let entries: fs1.Dirent[];
	try {
		entries = await fs.readdir(dir, { withFileTypes: true });
	} catch (err) {
		if (isEnoent(err)) return [];
		logger.warn("Failed to discover extensions in directory", { path: dir, error: String(err) });
		return [];
	}

	for (const entry of entries) {
		const entryPath = path.join(dir, entry.name);

		if ((entry.isFile() || entry.isSymbolicLink()) && isExtensionFile(entry.name)) {
			discovered.push(entryPath);
			continue;
		}

		if (entry.isDirectory() || entry.isSymbolicLink()) {
			const resolved = await resolveExtensionEntries(entryPath);
			if (resolved) {
				discovered.push(...resolved);
			}
		}
	}

	return discovered;
}

/**
 * Discover and load extensions from standard locations.
 */
/** Extensions bundled with xcsh and loaded by default (before user extensions). */
const BUNDLED_EXTENSIONS: ReadonlyArray<{ name: string; factory: ExtensionFactory }> = [
	// First here means last after loadBundledExtensions' prepend.  The reporter's
	// before_agent_start handler must establish its semantic turn before this
	// acceptance-only extension can pause inside the native UI prompt.
	{ name: "native-lifecycle-control", factory: nativeLifecycleControl },
	{ name: "herdr-reporter", factory: herdrReporter },
	{ name: "herdr-terminal", factory: herdrTerminal },
	{ name: "sandbox-guard", factory: sandboxGuard },
];

/**
 * Load the extensions that ship with xcsh. They share the runtime and event bus
 * of the discovered user extensions and are prepended so user extensions keep the
 * ability to override. A bundled extension that throws is recorded as an error
 * but never aborts the overall load.
 */
async function loadBundledExtensions(
	result: LoadExtensionsResult,
	cwd: string,
	eventBus: EventBus,
	isDisabled: (name: string) => boolean,
): Promise<void> {
	for (const { name, factory } of BUNDLED_EXTENSIONS) {
		if (isDisabled(name)) continue;
		try {
			const extension = await loadExtensionFromFactory(factory, cwd, eventBus, result.runtime, `bundled:${name}`);
			result.extensions.unshift(extension);
		} catch (err) {
			result.errors.push({
				path: `bundled:${name}`,
				error: err instanceof Error ? err.message : String(err),
			});
		}
	}
}

export async function discoverAndLoadExtensions(
	configuredPaths: string[],
	cwd: string,
	eventBus?: EventBus,
	disabledExtensionIds: string[] = [],
	pluginHome: string = os.homedir(),
	previousOwners: readonly string[] = [],
): Promise<LoadExtensionsResult> {
	// Plugin lifecycle operations can change the registry while this process is
	// running. Clear cached registry misses before rebuilding the synchronous
	// plugin-root view for an install, enable, or reload in the same session.
	clearCapabilityFsCache();
	clearXcshPluginRootsCache({ rewarm: false });
	await preloadPluginRoots(pluginHome, cwd);
	const allPaths: string[] = [];
	const seen = new Set<string>();
	const disabled = new Set(disabledExtensionIds);

	const isDisabledName = (name: string): boolean => disabled.has(`extension-module:${name}`);

	const addPath = (extPath: string): void => {
		const resolved = path.resolve(extPath);
		if (!seen.has(resolved)) {
			seen.add(resolved);
			allPaths.push(extPath);
		}
	};

	const addPaths = (paths: string[]) => {
		for (const extPath of paths) {
			if (isDisabledName(getExtensionNameFromPath(extPath))) continue;
			addPath(extPath);
		}
	};

	// 1. Discover extension modules via capability API (native .omp/.pi only)
	const discovered = await logger.time("ext:discoverCapability", () =>
		loadCapability<ExtensionModule>(extensionModuleCapability.id, { cwd }),
	);
	for (const ext of discovered.items) {
		if (ext._source.provider !== "native") continue;
		if (isDisabledName(ext.name)) continue;
		addPath(ext.path);
	}

	// 2. Discover extension entry points from installed plugins (node_modules path)
	addPaths(await logger.time("ext:pluginPaths", () => getAllPluginExtensionPaths(cwd)));

	// 2b. Discover extension entry points from marketplace-cached plugins
	const marketplaceDiagnostics: Array<{ path: string; error: string }> = [];
	await logger.time("ext:marketplaceRoots", async () => {
		for (const root of getPreloadedPluginRoots()) {
			try {
				const rootPath = await fs.realpath(root.path);
				const canonicalPath = path.join(rootPath, ".xcsh-plugin", "plugin.json");
				let canonical: { extensions?: unknown; lifecycle?: { integrations?: unknown } } | undefined;
				try {
					canonical = await Bun.file(canonicalPath).json();
				} catch {
					// A marketplace plugin may use package metadata only.
				}

				const minimumRuntimeVersion = (canonical as { minimumRuntimeVersion?: string } | undefined)
					?.minimumRuntimeVersion;
				if (minimumRuntimeVersion) assertRuntimeRequirement({ name: root.plugin, minimumRuntimeVersion });
				// The canonical manifest owns an explicitly declared extension list. Older marketplace
				// plugins keep lifecycle metadata in that manifest and their extension declaration in
				// package.json, so use the established package contract only when it is omitted.
				let extensions = canonical?.extensions;
				let declarationPath = canonicalPath;
				if (extensions === undefined) {
					const packagePath = path.join(rootPath, "package.json");
					const pkg = await Bun.file(packagePath)
						.json()
						.catch(error => {
							// Content-only marketplace plugins may ship only a canonical manifest.
							if (!isEnoent(error)) throw error;
						});
					extensions = pkg?.xcsh?.extensions ?? pkg?.pi?.extensions;
					declarationPath = packagePath;
				}

				let loadedEntries = 0;
				if (Array.isArray(extensions)) {
					for (const entry of extensions) {
						if (typeof entry !== "string") continue;
						if (path.isAbsolute(entry) || entry.includes("..")) continue;
						let resolved: string;
						try {
							resolved = await fs.realpath(path.resolve(rootPath, entry));
						} catch {
							continue;
						}
						if (!resolved.startsWith(rootPath + path.sep) && resolved !== rootPath) continue;
						if (isDisabledName(getExtensionNameFromPath(resolved))) continue;
						addPath(resolved);
						loadedEntries++;
					}
				}

				const integrations = canonical?.lifecycle?.integrations;
				if (Array.isArray(integrations) && integrations.some(id => typeof id === "string") && loadedEntries === 0) {
					marketplaceDiagnostics.push({
						path: root.path,
						error: `Marketplace plugin ${root.plugin} declares lifecycle integrations but no extension entrypoint could be loaded from ${declarationPath}`,
					});
				}
			} catch (error) {
				marketplaceDiagnostics.push({
					path: root.path,
					error: `Failed to read marketplace extension metadata: ${error instanceof Error ? error.message : String(error)}`,
				});
			}
		}
	});

	// 3. Explicitly configured paths
	for (const configuredPath of configuredPaths) {
		const resolved = resolvePath(configuredPath, cwd);

		let stat: fs1.Stats | null = null;
		try {
			stat = await fs.stat(resolved);
		} catch (err) {
			if (!isEnoent(err)) throw err;
		}

		if (stat?.isDirectory()) {
			const entries = await resolveExtensionEntries(resolved);
			if (entries) {
				addPaths(entries);
				continue;
			}

			const discovered = await discoverExtensionsInDir(resolved);
			if (discovered.length > 0) {
				addPaths(discovered);
			}
			continue;
		}

		addPath(resolved);
	}

	const resolvedEventBus = eventBus ?? new EventBus();
	// Resolve the desired paths before retiring previous file-based registrations.
	// A version or scope switch may keep the integration ID but change its owner.
	for (const owner of previousOwners) {
		if (!path.isAbsolute(owner) || seen.has(owner)) continue;
		integrationRegistry.unregisterOwner(owner);
		personProfileService.unregisterProfileCollectorsByRegistrant(owner);
	}

	const result = await logger.time("ext:loadLoop", () => loadExtensions(allPaths, cwd, resolvedEventBus));
	result.errors.push(...marketplaceDiagnostics);
	await logger.time("ext:loadBundled", () => loadBundledExtensions(result, cwd, resolvedEventBus, isDisabledName));
	return result;
}
