import * as fs from "node:fs";
import * as path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { getXCSHConfigDir, getXCSHDefaultLoginProfilePath } from "@f5-sales-demo/pi-utils/dirs";
import {
	isContextId,
	newContextId,
	SAVED_CONNECTION_VERSION,
	type SavedXcConnection,
} from "@f5-sales-demo/pi-utils/xcsh-profile";
import { isSavedContextToken, savedContextOrigin, validateSavedContextRecord } from "./saved-context-schema";
import type { DelegatedTenant } from "./xcsh-delegated-access";
import { contextScope, SECRET_ENV_PATTERNS } from "./xcsh-env";
import {
	fetchScim,
	httpsOrigin,
	isScimToken,
	SCIM_VALIDATION_PATH,
	type ScimBinding,
	ScimCredentialStore,
	scimBinding,
} from "./xcsh-scim";

export interface ContextTarget {
	/** Saved profile UUID. */
	name: string;
}
export interface ContextChoice {
	target: ContextTarget;
	context?: XCSHContext;
	error?: string;
	file?: string;
	duplicates?: string[];
}

export interface ContextChoiceListing {
	choices: ContextChoice[];
	unreadable?: string;
}

export function profileDirectoryWarnings(listing: ContextChoiceListing): string[] {
	return listing.unreadable ? [`Check read access to the profile directory ${listing.unreadable}.`] : [];
}

export const CURRENT_SCHEMA_VERSION = SAVED_CONNECTION_VERSION;

export const CURRENT_EXPORT_VERSION = 3;

export interface ExportBundle {
	/** Export format version — distinct from per-context XCSHContext.version (schema version). */
	version: number;
	exportedAt: string;
	/** When true, importContexts rejects this bundle. */
	tokensMasked: boolean;
	/** Same shape as on-disk context JSON. Tokens masked iff tokensMasked=true. */
	profiles: ReturnType<typeof savedProfile>[];
}

export interface ImportResult {
	imported: string[];
	overwritten: string[];
	skipped: string[];
}

export interface ProfileImportPreviewEntry {
	id: string;
	selector: string;
	apiUrl: string;
}

export interface ProfileImportPreview {
	additions: ProfileImportPreviewEntry[];
	replacements: ProfileImportPreviewEntry[];
	skips: ProfileImportPreviewEntry[];
}

/**
 * A reviewed import proposal. Only the redacted preview is enumerable; the
 * credential-bearing proposal remains in the commit closure and is never
 * returned as data that a UI might render, log, or send to a model.
 */
export interface PreparedProfileImport {
	readonly preview: ProfileImportPreview;
	commit(): Promise<ImportResult>;
}

interface ImportPlan {
	result: ImportResult;
	preview: ProfileImportPreview;
	revisions: Map<string, string | null>;
	changes: Map<string, string>;
	oldBindings: ScimBinding[];
}

export interface KnowledgeSource {
	url: string;
	label?: string;
	type?: "llms-txt" | "skill-dir" | "docs-site";
}

export interface XCSHContext {
	kind?: "connection";
	delegatedAccess?: true;
	name: string;
	apiUrl: string;
	apiToken: string;
	defaultNamespace: string;
	delegatedTenant?: DelegatedTenant;
	env?: Record<string, string>;
	/** Env var names from `env` whose values should be masked in output (e.g. ["XCSH_USERNAME"]). */
	sensitiveKeys?: string[];
	knowledgeSources?: KnowledgeSource[];
	includeSkills?: string[];
	excludeSkills?: string[];
	version?: number;
	metadata?: {
		createdAt?: string;
		expiresAt?: string;
		lastRotatedAt?: string;
		rotateAfterDays?: number;
	};
}

export function contextProfileScope(context: Pick<XCSHContext, "apiUrl">): string {
	return contextScope({ apiUrl: context.apiUrl });
}

export function contextSelector(context: Pick<XCSHContext, "apiUrl" | "name">): string {
	return `${contextProfileScope(context)}@${context.name}`;
}

function contextMatchesSelector(context: XCSHContext, selector: string): boolean {
	return (
		selector === context.name ||
		selector === context.apiUrl ||
		selector === contextProfileScope(context) ||
		selector === contextSelector(context)
	);
}

/** Use a short tenant selector when it identifies exactly one profile. */
export function contextSelectionCommands({ choices }: ContextChoiceListing) {
	const counts = new Map<string, number>();
	const available = choices.flatMap(({ context, target }) => {
		if (!context) return [];
		const scope = contextProfileScope(context);
		counts.set(scope, (counts.get(scope) ?? 0) + 1);
		return [{ context, target, scope }];
	});
	return available.map(({ context, target, scope }) => {
		const needsId = counts.get(scope)! > 1;
		const exactValue = contextSelector(context);
		const peers = available.filter(peer => peer.scope === scope && peer.target.name !== target.name);
		let prefixLength = 8;
		while (peers.some(peer => peer.target.name.startsWith(target.name.slice(0, prefixLength)))) prefixLength++;
		return {
			context,
			target,
			scope,
			value: needsId ? exactValue : scope,
			exactValue,
			needsId,
			idPrefix: target.name.slice(0, prefixLength),
		};
	});
}

function savedProfile(context: XCSHContext): SavedXcConnection {
	const {
		name: id,
		kind: _kind,
		delegatedTenant: _scope,
		defaultNamespace: _namespace,
		version: _version,
		...fields
	} = context;
	return { ...fields, id, kind: "connection", version: SAVED_CONNECTION_VERSION };
}

function sameSavedProfile(a: XCSHContext, b: XCSHContext): boolean {
	return isDeepStrictEqual(JSON.parse(JSON.stringify(savedProfile(a))), JSON.parse(JSON.stringify(savedProfile(b))));
}

function readSavedFile(file: string): string | null {
	let descriptor: number;
	try {
		descriptor = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
		throw error;
	}
	try {
		if (!fs.fstatSync(descriptor).isFile()) throw new Error("Expected a regular file.");
		return fs.readFileSync(descriptor, "utf8");
	} finally {
		fs.closeSync(descriptor);
	}
}

function credentialPair(context: Pick<XCSHContext, "apiUrl" | "apiToken">): string {
	return JSON.stringify([context.apiUrl, context.apiToken]);
}

function profilesByCredential(contexts: Iterable<XCSHContext>): Map<string, XCSHContext[]> {
	const pairs = new Map<string, XCSHContext[]>();
	for (const context of contexts) {
		const key = credentialPair(context);
		const group = pairs.get(key) ?? [];
		group.push(context);
		pairs.set(key, group);
	}
	return pairs;
}

export class ContextError extends Error {
	constructor(
		message: string,
		readonly contextName?: string,
	) {
		super(message);
		this.name = "ContextError";
	}
}

export class DuplicateContextError extends ContextError {
	readonly profiles: readonly Pick<XCSHContext, "apiUrl" | "name">[];

	constructor(profiles: readonly XCSHContext[]) {
		super(`Duplicate credentials. Existing profiles: ${profiles.map(contextSelector).join(", ")}.`);
		this.profiles = profiles.map(({ name, apiUrl }) => ({ name, apiUrl }));
	}
}

export type ScimManagementResult =
	| { target: ContextTarget; saved: true }
	| { target: ContextTarget; removed: true }
	| { status: "connected" | "error"; httpStatus: number }
	| { status: "offline" };

export type ProfileLock = <T>(file: string, operation: () => T) => T;

function withNodeProfileLock<T>(file: string, operation: () => T): T {
	const sqlite = process.getBuiltinModule("node:sqlite");
	if (!sqlite) throw new ContextError("This host does not provide Node SQLite.");
	const lock = new sqlite.DatabaseSync(file);
	try {
		lock.exec("PRAGMA busy_timeout = 5000");
		lock.exec("BEGIN IMMEDIATE");
		try {
			const result = operation();
			lock.exec("COMMIT");
			return result;
		} catch (error) {
			lock.exec("ROLLBACK");
			throw error;
		}
	} finally {
		lock.close();
	}
}

export class ProfileStore {
	readonly #configDir: string;

	constructor(
		configDir = getXCSHConfigDir(),
		private readonly withLock: ProfileLock = withNodeProfileLock,
		private readonly warn: (message: string) => void = () => {},
	) {
		this.#configDir = configDir;
	}

	async listContexts(): Promise<XCSHContext[]> {
		return this.inventory();
	}

	protected resolveSavedTarget(target: ContextTarget) {
		const file = this.targetPath(target);
		try {
			const raw = readSavedFile(file);
			const context = raw === null ? undefined : this.#validateContextShape(JSON.parse(raw), target.name);
			if (context && raw !== null) return { context, file, raw };
		} catch {
			// JSON parser and file errors can contain untrusted profile data.
		}
		throw new ContextError(`Profile '${target.name}' was not found or is invalid. Run /login list.`);
	}

	resolveTarget(target: ContextTarget): XCSHContext {
		return this.resolveSavedTarget(target).context;
	}

	reviewTarget(target: ContextTarget): { context: XCSHContext; raw: string } {
		return this.resolveSavedTarget(target);
	}

	protected getScimBinding(target: ContextTarget, expected?: { apiUrl: string; apiToken: string }): ScimBinding {
		const { context, file } = this.resolveSavedTarget(target);
		const origin = context.apiUrl;
		const binding = scimBinding(file, origin);
		if (!binding || (expected && (origin !== httpsOrigin(expected.apiUrl) || context.apiToken !== expected.apiToken)))
			throw new ContextError("SCIM requires the admitted saved context and its HTTPS tenant.");
		return binding;
	}

	#inlineScimBinding(file: string, raw?: string): ScimBinding | undefined {
		try {
			const parsed = JSON.parse(raw ?? fs.readFileSync(file, "utf8"));
			const origin = httpsOrigin(parsed.apiUrl);
			return origin ? scimBinding(file, origin) : undefined;
		} catch {
			return undefined;
		}
	}

	#retireScimBinding(binding: ScimBinding | undefined): void {
		if (!binding) return;
		try {
			new ScimCredentialStore(this.#configDir).remove(binding);
		} catch {
			this.warn("Could not remove the SCIM credential for a replaced profile revision.");
		}
	}

	protected readScimCredential(
		target: ContextTarget,
		expected: { apiUrl: string; apiToken: string },
		admittedRevision?: string,
	): { origin: string; token: string } {
		const binding = this.getScimBinding(target, expected);
		if (binding.revision !== admittedRevision)
			throw new ContextError("Saved login profile changed. Select it again before using SCIM.");
		const token = new ScimCredentialStore(this.#configDir).read(binding);
		if (!token)
			throw new ContextError(
				"No SCIM credential for this context. Use `xcsh login scim SELECTOR set --token-stdin`.",
			);
		return { origin: binding.origin, token };
	}

	async manageScim(
		target: ContextTarget,
		action: "set" | "validate" | "remove",
		token?: string,
		expected?: string,
	): Promise<ScimManagementResult> {
		const resolveBinding = () => {
			if (expected !== undefined && this.reviewTarget(target).raw !== expected)
				throw new ContextError("Saved login profile changed. Select it again before managing SCIM.");
			return this.getScimBinding(target);
		};
		const store = new ScimCredentialStore(this.#configDir);
		switch (action) {
			case "set":
				if (!isScimToken(token)) throw new ContextError("Token stdin must contain one valid SCIM Bearer token.");
				this.#withProfileLock(() => store.write(resolveBinding(), token));
				return { target, saved: true };
			case "remove":
				this.#withProfileLock(() => store.remove(resolveBinding()));
				return { target, removed: true };
			case "validate": {
				const binding = resolveBinding();
				const savedToken = store.read(binding);
				if (!savedToken) throw new ContextError("No SCIM credential for this context. Set it with --token-stdin.");
				try {
					const response = await fetchScim(
						new URL(SCIM_VALIDATION_PATH, binding.origin),
						savedToken,
						AbortSignal.timeout(5000),
					);
					await response.body?.cancel().catch(() => {});
					return {
						status: response.ok ? "connected" : "error",
						httpStatus: response.status,
					};
				} catch {
					return { status: "offline" };
				}
			}
		}
	}

	async listChoices(): Promise<ContextChoice[]> {
		const listing = this.inspectChoices();
		if (listing.unreadable) throw new ContextError("Cannot read the saved profile directory.");
		return listing.choices;
	}

	inspectChoices(): ContextChoiceListing {
		const choices: ContextChoice[] = [];
		let files: string[];
		try {
			files = fs.readdirSync(this.loginProfilesDir);
		} catch (error) {
			return (error as NodeJS.ErrnoException).code === "ENOENT"
				? { choices }
				: { choices, unreadable: this.loginProfilesDir };
		}
		for (const file of files.filter(file => file.endsWith(".json")).sort()) {
			const name = file.slice(0, -5);
			// Escape control characters in filenames displayed by the CLI or TUI.
			const target = { name: isContextId(name) ? name : JSON.stringify(name).slice(1, -1) };
			if (!isContextId(name)) {
				choices.push({ target, error: "Invalid profile filename. Expected a UUID.", file: JSON.stringify(file) });
				continue;
			}
			try {
				choices.push({ target, context: this.resolveTarget(target) });
			} catch {
				choices.push({ target, error: "Unreadable or invalid v4 profile.", file });
			}
		}
		const pairs = profilesByCredential(choices.flatMap(({ context }) => (context ? [context] : [])));
		for (const choice of choices) {
			if (!choice.context) continue;
			const duplicates = pairs.get(credentialPair(choice.context))!;
			if (duplicates.length > 1)
				choice.duplicates = duplicates.filter(peer => peer.name !== choice.target.name).map(contextSelector);
		}
		return { choices };
	}

	selectTarget(selector: string): ContextTarget {
		return { name: this.selectProfile(selector).name };
	}

	selectProfile(selector: string): XCSHContext {
		const listing = this.inspectChoices();
		if (listing.unreadable) throw new ContextError("Cannot read the saved profile directory.");
		const matches = listing.choices.filter(({ context }) => context && contextMatchesSelector(context, selector));
		if (matches.length > 1)
			throw new ContextError(
				`Ambiguous login profile. Choose ${matches.map(choice => contextSelector(choice.context!)).join(", ")}.`,
			);
		if (!matches[0]) throw new ContextError("Login profile not found or invalid. Run /login list.");
		return matches[0].context!;
	}

	protected readDefault(): { id: string; origin: string } | null {
		try {
			const raw = readSavedFile(this.defaultLoginProfilePath);
			if (raw === null) return null;
			const record = JSON.parse(raw);
			if (
				isContextId(record?.id) &&
				typeof record.origin === "string" &&
				savedContextOrigin(record.origin) === record.origin
			)
				return record;
		} catch {
			// Treat malformed and unreadable selections as unavailable.
		}
		throw new ContextError("Saved default is invalid. Use xcsh login default SELECTOR or --clear.");
	}

	getDefault(): { id: string; selector: string; origin: string } | null {
		const record = this.readDefault();
		if (!record) return null;
		const context = this.resolveTarget({ name: record.id });
		if (context.apiUrl !== record.origin)
			throw new ContextError("The default profile endpoint changed. Set the default again or clear it.");
		return { id: record.id, selector: contextSelector(context), origin: record.origin };
	}

	setDefault(selector: string | null): ReturnType<ProfileStore["getDefault"]> {
		return this.#withProfileLock(() => {
			if (selector === null) {
				fs.rmSync(this.defaultLoginProfilePath, { force: true });
				return null;
			}
			const profile = this.selectProfile(selector);
			this.#commitFiles(
				new Map([[this.defaultLoginProfilePath, JSON.stringify({ id: profile.name, origin: profile.apiUrl })]]),
			);
			return { id: profile.name, selector: contextSelector(profile), origin: profile.apiUrl };
		});
	}

	/** Shared preflight for CLI and interactive drafts, repeated when a write commits. */
	checkConnectionCredentials(apiUrl: string, apiToken: string, except?: string): XCSHContext[] {
		const origin = savedContextOrigin(apiUrl);
		if (!origin) throw new ContextError("Tenant URL must be HTTPS without embedded credentials.");
		if (!isSavedContextToken(apiToken)) throw new ContextError("Enter a valid raw API token.");
		return this.inventory().filter(
			profile => profile.name !== except && profile.apiUrl === origin && profile.apiToken === apiToken,
		);
	}

	/** Save a draft against the exact bytes read before verifying credentials. */
	async saveTarget(target: ContextTarget, context: XCSHContext, expected: string | null): Promise<void> {
		this.validateContextName(target.name);
		if (context.name !== target.name) throw new ContextError("Saved profile ID cannot change.");
		const payload = this.#validateContextShape(savedProfile(context), target.name);
		if (!payload) throw new ContextError("Invalid login profile configuration.");
		this.#withProfileLock(() => {
			const file = this.targetPath(target);
			const current = readSavedFile(file);
			if (current !== expected)
				throw new ContextError("Saved login profile changed. Reopen the editor to review the current values.");
			const prior = current === null ? undefined : this.resolveTarget(target);
			if (prior && prior.apiUrl !== payload.apiUrl && prior.apiToken === payload.apiToken)
				throw new ContextError("Provide a new API token when changing the tenant endpoint.");
			const duplicate = this.checkConnectionCredentials(payload.apiUrl, payload.apiToken, target.name);
			if (duplicate.length && (!prior || credentialPair(prior) !== credentialPair(payload)))
				throw new DuplicateContextError(duplicate);
			if (prior && sameSavedProfile(prior, payload)) return;
			const oldBinding = current === null ? undefined : this.#inlineScimBinding(file, current);
			this.#commitFiles(new Map([[file, JSON.stringify(savedProfile(payload), null, 2)]]));
			this.#retireScimBinding(oldBinding);
		});
		await this.listContexts();
	}

	targetPath(target: ContextTarget): string {
		this.validateContextName(target.name);
		return path.join(this.loginProfilesDir, `${target.name}.json`);
	}

	get loginProfilesDir(): string {
		return path.join(this.#configDir, "login-profiles");
	}

	get defaultLoginProfilePath(): string {
		return getXCSHDefaultLoginProfilePath(this.#configDir);
	}

	protected inventory(): XCSHContext[] {
		const listing = this.inspectChoices();
		if (listing.unreadable) throw new ContextError("Cannot read the saved profile directory.");
		return listing.choices.flatMap(({ context }) => (context ? [context] : []));
	}

	async createContext(
		context: Omit<XCSHContext, "metadata" | "version" | "name">,
		name = newContextId(),
	): Promise<XCSHContext> {
		const target = { name };
		await this.saveTarget(target, { ...context, name, metadata: { createdAt: new Date().toISOString() } }, null);
		return this.resolveTarget(target);
	}

	async deleteContext(name: string, expected?: string): Promise<void> {
		const file = this.targetPath({ name });
		this.#withProfileLock(() => {
			const original = readSavedFile(file);
			if (original === null) throw new ContextError(`Profile '${name}' was not found.`);
			if (expected !== undefined && original !== expected)
				throw new ContextError("Saved login profile changed. Review it again.");
			const binding = this.#inlineScimBinding(file, original);
			fs.unlinkSync(file);
			this.#retireScimBinding(binding);
		});
	}

	/**
	 * Export one or more contexts as an ExportBundle. Contexts are deep-cloned
	 * before any masking to guarantee the in-memory cache (#contextsCache and
	 * #activeContext, which may share references) is never mutated.
	 *
	 * When includeToken is false, apiToken and every env value whose key is in
	 * sensitiveKeys is replaced with the masked form. The envelope's
	 * tokensMasked flag reflects this so importContexts can refuse masked
	 * bundles.
	 *
	 * Throws ContextError when a requested name does not exist on disk.
	 */
	async exportContexts(opts: { names?: string[]; includeToken: boolean }): Promise<ExportBundle> {
		const all = await this.listContexts();
		let selected: XCSHContext[];
		if (opts.names && opts.names.length > 0) {
			const byName = new Map(all.map(p => [p.name, p]));
			selected = [];
			const missing: string[] = [];
			for (const n of opts.names) {
				const p = byName.get(n);
				if (!p) missing.push(n);
				else selected.push(p);
			}
			if (missing.length > 0) {
				throw new ContextError(`Context(s) not found: ${missing.join(", ")}.`, missing[0]);
			}
		} else {
			selected = all;
		}

		// Deep-clone BEFORE masking. maskToken is destructive; mutating cache
		// entries would break subsequent activate/validate/show operations.
		const cloned = selected.map(p => structuredClone(p));

		if (!opts.includeToken) {
			for (const p of cloned) {
				p.apiToken = "••••";
				if (p.env) {
					// Mask env values whose key is either in sensitiveKeys OR
					// matches SECRET_ENV_PATTERNS. Mirrors the show() handler's
					// masking contract: `setEnvVars` auto-populates sensitiveKeys
					// from the pattern, but contexts edited directly on disk or
					// imported from older formats may have secret-looking keys
					// (e.g. XCSH_CONSOLE_PASSWORD, *_TOKEN, *_SECRET) without
					// `sensitiveKeys` entries. Export must match show() to avoid
					// leaking credentials that show() already masks.
					const sensitive = new Set(p.sensitiveKeys ?? []);
					for (const k of Object.keys(p.env)) {
						if (sensitive.has(k) || SECRET_ENV_PATTERNS.test(k)) {
							p.env[k] = "••••";
						}
					}
				}
			}
		}

		return {
			version: CURRENT_EXPORT_VERSION,
			exportedAt: new Date().toISOString(),
			tokensMasked: !opts.includeToken,
			profiles: cloned.map(context => savedProfile(context)),
		};
	}

	prepareImport(bundle: unknown, opts: { overwrite: boolean }): PreparedProfileImport {
		if (!bundle || typeof bundle !== "object" || Array.isArray(bundle))
			throw new ContextError("Import bundle must be a JSON object.");
		const { version, tokensMasked, profiles } = bundle as Record<string, unknown>;
		if (version !== CURRENT_EXPORT_VERSION || typeof tokensMasked !== "boolean" || !Array.isArray(profiles))
			throw new ContextError(
				`Invalid import bundle. Expected version ${CURRENT_EXPORT_VERSION}, tokensMasked, and profiles.`,
			);
		if (tokensMasked) throw new ContextError("Bundle contains masked tokens. Re-export with --include-token.");

		const proposed = new Map<string, XCSHContext>();
		for (const [index, raw] of profiles.entries()) {
			const id = raw?.id;
			const profile = isContextId(id) && this.#validateContextShape(structuredClone(raw), id);
			if (!profile)
				throw new ContextError(
					`Import entry ${index + 1} is an invalid profile. Expected a v${CURRENT_SCHEMA_VERSION} connection.`,
				);
			if (proposed.has(id)) throw new ContextError(`Import bundle contains duplicate profile ID ${id}.`);
			proposed.set(id, profile);
		}
		const prepared = this.#withProfileLock(() => this.#planImport(proposed, opts.overwrite));
		let consumed = false;
		const approval = { preview: prepared.preview } as PreparedProfileImport;
		Object.defineProperty(approval, "commit", {
			enumerable: false,
			value: async () => {
				if (consumed) throw new ContextError("Import approval is no longer current. Review the bundle again.");
				consumed = true;
				const result = this.#withProfileLock(() => {
					for (const [file, expected] of prepared.revisions) {
						if (readSavedFile(file) !== expected)
							throw new ContextError("Saved profiles changed after review. Review the import bundle again.");
					}
					const current = this.#planImport(proposed, opts.overwrite);
					this.#commitFiles(current.changes);
					for (const binding of current.oldBindings) this.#retireScimBinding(binding);
					return current.result;
				});
				await this.listContexts();
				return result;
			},
		});
		return Object.freeze(approval);
	}

	async importContexts(bundle: unknown, opts: { overwrite: boolean }): Promise<ImportResult> {
		return this.prepareImport(bundle, opts).commit();
	}

	#planImport(proposed: ReadonlyMap<string, XCSHContext>, overwrite: boolean): ImportPlan {
		const inventory = new Map(this.inventory().map(profile => [profile.name, profile]));
		const next = new Map(inventory);
		const changes = new Map<string, string>();
		const revisions = new Map<string, string | null>();
		const oldBindings: ScimBinding[] = [];
		const result: ImportResult = { imported: [], overwritten: [], skipped: [] };
		const preview: ProfileImportPreview = { additions: [], replacements: [], skips: [] };
		for (const [id, profile] of proposed) {
			const file = this.targetPath({ name: id });
			const raw = readSavedFile(file);
			revisions.set(file, raw);
			const prior = inventory.get(id);
			const entry = { id, selector: contextSelector(profile), apiUrl: profile.apiUrl };
			if (prior && sameSavedProfile(prior, profile)) {
				result.skipped.push(id);
				preview.skips.push(entry);
				continue;
			}
			if (raw !== null && !overwrite)
				throw new ContextError(`Profile '${id}' exists. Use --overwrite to replace it.`);
			if (prior && prior.apiUrl !== profile.apiUrl && prior.apiToken === profile.apiToken)
				throw new ContextError(`Profile '${id}' requires a new API token when changing its endpoint.`);
			const binding = raw === null ? undefined : this.#inlineScimBinding(file, raw);
			if (binding) oldBindings.push(binding);
			next.set(id, profile);
			changes.set(file, JSON.stringify(savedProfile(profile), null, 2));
			(raw === null ? result.imported : result.overwritten).push(id);
			(raw === null ? preview.additions : preview.replacements).push(entry);
		}

		// An unrelated import can proceed while the user corrects existing duplicates.
		for (const group of profilesByCredential(next.values()).values()) {
			if (
				group.length > 1 &&
				group.some(profile => {
					const prior = inventory.get(profile.name);
					return !prior || credentialPair(prior) !== credentialPair(profile);
				})
			)
				throw new DuplicateContextError(group);
		}
		return { result, preview, revisions, changes, oldBindings };
	}

	/** SQLite's writer lock is process-owned and released by the OS if the process exits. */
	#withProfileLock<T>(operation: () => T): T {
		fs.mkdirSync(this.#configDir, { recursive: true, mode: 0o700 });
		const file = path.join(this.#configDir, ".profiles.lock");
		const fd = fs.openSync(
			file,
			fs.constants.O_RDWR | fs.constants.O_CREAT | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK,
			0o600,
		);
		try {
			if (!fs.fstatSync(fd).isFile()) throw new ContextError("Invalid profile lock file.");
			if (process.platform !== "win32") fs.fchmodSync(fd, 0o600);
		} finally {
			fs.closeSync(fd);
		}
		return this.withLock(file, operation);
	}

	/** Stage every write before the first replacement. Keep the old inodes for rollback. */
	#commitFiles(changes: ReadonlyMap<string, string>): void {
		if (!changes.size) return;
		const directory = path.dirname(changes.keys().next().value!);
		fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
		const scratch = fs.mkdtempSync(path.join(directory, ".profile-write-"));
		const staged: { destination: string; temporary: string; backup?: string }[] = [];
		const applied: typeof staged = [];
		let preserve = false;
		try {
			for (const [destination, content] of changes) {
				const temporary = path.join(scratch, String(staged.length));
				fs.writeFileSync(temporary, content, { mode: 0o600, flag: "wx" });
				let backup: string | undefined;
				if (changes.size > 1 && readSavedFile(destination) !== null) {
					backup = `${temporary}.previous`;
					fs.linkSync(destination, backup);
				}
				staged.push({ destination, temporary, backup });
			}
			for (const entry of staged) {
				fs.renameSync(entry.temporary, entry.destination);
				applied.push(entry);
			}
		} catch {
			for (const { backup, destination } of applied.reverse()) {
				try {
					if (backup) fs.renameSync(backup, destination);
					else fs.unlinkSync(destination);
				} catch {
					preserve = true;
				}
			}
			throw new ContextError(
				preserve
					? `Profile write failed. Rollback files are in ${scratch}.`
					: "Profile write failed. Check filesystem permissions and retry.",
			);
		} finally {
			if (!preserve) {
				try {
					fs.rmSync(scratch, { recursive: true, force: true });
				} catch {
					this.warn("Could not remove profile staging files.");
				}
			}
		}
	}

	protected validateContextName(name: string): void {
		if (!isContextId(name)) throw new ContextError("Invalid saved profile UUID.");
	}

	#validateContextShape(value: unknown, id: string): XCSHContext | undefined {
		const profile = validateSavedContextRecord(value, id);
		if (!profile) return;
		const { id: name, $schema: _schema, ...fields } = profile;
		return { ...fields, name, defaultNamespace: "default" };
	}
}
