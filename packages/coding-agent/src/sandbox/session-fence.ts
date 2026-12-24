/**
 * Resolving a session's filesystem boundary from its settings.
 *
 * Two places need the same boundary: the `sandbox-guard` extension, which gates every tool call, and
 * the bash tool, which both confines its shell with it and must refuse an internal URL that resolves
 * outside it (#2468). They read settings from different places — the guard has only the module-global
 * proxy, while the bash tool holds its session's own `Settings` instance, which `createAgentSession`
 * may have been given as an isolated one. So the reader is a parameter rather than an import: a
 * `cwd`-only signature cannot tell two same-cwd sessions apart, and would enforce one session's
 * boundary in the other.
 *
 * This returns a `ContainmentFence`, which is the *only* boundary object (#2624). It used to return a
 * `SandboxPolicy` — deny-by-default, confined to the cwd — while the fence below it was
 * allow-by-default with targeted denies, so the effective boundary was their intersection and the
 * intersection refused ordinary work. One object means the pre-check and the kernel cannot disagree.
 */

import * as os from "node:os";
import * as path from "node:path";
import { buildContainmentFence, type ContainmentFence } from "./containment";
import { isRemoteAsk } from "./remote-permissions";

/**
 * Trusted context added to commands launched by the fenced model bash tool.
 *
 * A subprocess cannot infer the session anchor after a command-local `cd`, and an inherited OS
 * sandbox cannot be loosened. The installed sandbox diagnostic uses these values to place its
 * allow-side fixtures inside paths the live bash profile already grants instead of inventing a
 * second workspace under the system temp directory (#2800).
 */
export const SANDBOX_SESSION_ROOT_ENV = "XCSH_SANDBOX_SESSION_ROOT";
export const SANDBOX_OPERATOR_HOME_ENV = "XCSH_SANDBOX_OPERATOR_HOME";
export const SANDBOX_CHECK_NAMED_SIBLING_ENV = "XCSH_SANDBOX_CHECK_NAMED_SIBLING";
export const SANDBOX_CHECK_NAMED_SIBLING_EXPECTATION_ENV = "XCSH_SANDBOX_CHECK_NAMED_SIBLING_EXPECTATION";

/** Choose a writable root for the live named-path probe without escaping an operator-home session. */
export function sandboxCheckSiblingRoot(workspace: string, operatorHome: string): string {
	const parent = path.dirname(workspace);
	return workspace === operatorHome || parent === workspace ? workspace : parent;
}

/** The slice of `Settings` this needs — supplied explicitly so the caller names its own source. */
export interface SettingsReader {
	get(key: string): unknown;
}

/** Bounded so a long-lived process holding many sessions cannot grow this without limit. */
const CACHE_LIMIT = 8;
const cache = new Map<string, ContainmentFence>();

/**
 * The global settings proxy throws before `Settings.init()` (some SDK and test contexts). Fall back
 * to the given default there so a caller never hard-fails on a missing setting.
 */
function readSetting<T>(settings: SettingsReader, key: string, fallback: T): T {
	try {
		const value = settings.get(key);
		return value === undefined ? fallback : (value as T);
	} catch {
		return fallback;
	}
}

/** Extra roots a caller grants beyond the settings — a session temp dir, the artifacts dir. */
export interface SessionFenceExtras {
	sessionTmp?: string;
	extraRoots?: readonly string[];
	/** Directory roots fenced by the tenant project boundary, even in the remote Full profile. */
	tenantSiblingRoots?: readonly string[];
}

/**
 * The session's fence for `workspace`, or undefined when sandboxing is off.
 *
 * Cached on the full effective configuration — the workspace plus the resolved enable flag, both
 * discovery-grant lists and any extra roots — not on the workspace alone. Keying on the lists is what lets
 * a mid-session `settings.override("sandbox.allowRead", …)` take effect, as when the Office pane grants
 * a user-picked folder; a workspace-only key would keep serving the stale fence and block the path that
 * was just granted. The key only ever triggers more rebuilds, never fewer restrictions.
 */
export function resolveSessionFence(
	workspace: string,
	settings: SettingsReader,
	extras: SessionFenceExtras = {},
): ContainmentFence | undefined {
	const ask = isRemoteAsk(settings as import("./remote-permissions").RuntimeSandboxSettings);
	const tenantSiblingRoots = extras.tenantSiblingRoots;
	if (tenantSiblingRoots !== undefined && !ask) {
		return {
			allow: [workspace],
			allowReadOnly: [],
			allowWriteOnly: [],
			deny: [...tenantSiblingRoots],
			denyOnSeatbelt: [],
			denyEnumerate: [],
		};
	}

	// Fail closed if the enable flag cannot be read.
	if (!readSetting(settings, "sandbox.enabled", true)) return undefined;

	const allowRead = readSetting<string[]>(settings, "sandbox.allowRead", []);
	const allowWrite = readSetting<string[]>(settings, "sandbox.allowWrite", []);
	const signature = [
		workspace,
		ask ? "remote-ask" : "operator-rights",
		JSON.stringify(allowRead),
		JSON.stringify(allowWrite),
		extras.sessionTmp ?? "",
		JSON.stringify(extras.extraRoots ?? []),
		JSON.stringify(tenantSiblingRoots ?? []),
	].join(" ");

	const cached = cache.get(signature);
	if (cached) return cached;

	// Session settings restore discovery; they do not reduce the operator's normal rights. The fence is a
	// cross-context courtesy, not a read-only/write-only privilege boundary. Treat either historical
	// allow-list as a full named-path grant so an old `sandbox.allowRead` entry cannot make a professional
	// tool fail when it writes credentials, state, or build output there. The low-level fence keeps
	// directional roots for specialized callers and tests, but ordinary xcsh sessions never emit them.
	const baseFence = buildContainmentFence({
		workspace,
		sessionTmp: extras.sessionTmp,
		extraRoots: ask
			? [...(extras.extraRoots ?? []), os.tmpdir(), ...allowWrite]
			: [...(extras.extraRoots ?? []), ...allowRead, ...allowWrite],
		readOnlyRoots: ask ? [path.parse(workspace).root, ...allowRead] : undefined,
		strictWorkspaceWrite: ask,
	});
	const fence = tenantSiblingRoots?.length
		? { ...baseFence, deny: [...baseFence.deny, ...tenantSiblingRoots] }
		: baseFence;
	if (cache.size >= CACHE_LIMIT) {
		const oldest = cache.keys().next();
		if (!oldest.done) cache.delete(oldest.value);
	}
	cache.set(signature, fence);
	return fence;
}
