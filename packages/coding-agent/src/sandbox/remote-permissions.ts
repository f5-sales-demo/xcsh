import type { FenceAccess } from "./containment";

export interface RuntimeSandboxSettings {
	get(key: string): unknown;
	override(path: any, value: any): void;
}

export type RemotePermissionProfile =
	| {
			approvalPolicy: "never";
			approvalsReviewer: "user";
			sandboxPolicy: { type: "dangerFullAccess" };
			activePermissionProfile: null;
	  }
	| {
			approvalPolicy: "on-request";
			approvalsReviewer: "user";
			sandboxPolicy: {
				type: "workspaceWrite";
				writableRoots: string[];
				networkAccess: false;
				excludeTmpdirEnvVar: false;
				excludeSlashTmp: false;
			};
			activePermissionProfile: { id: ":workspace" };
	  };

const FULL: RemotePermissionProfile = {
	approvalPolicy: "never",
	approvalsReviewer: "user",
	sandboxPolicy: { type: "dangerFullAccess" },
	activePermissionProfile: null,
};

interface AskState {
	profile: RemotePermissionProfile;
	readGrants: string[];
	writeGrants: string[];
}

const aliases = new WeakMap<RuntimeSandboxSettings, RuntimeSandboxSettings>();
const states = new WeakMap<RuntimeSandboxSettings, AskState>();

export function registerRemotePermissionSettingsAlias(
	alias: RuntimeSandboxSettings,
	settings: RuntimeSandboxSettings,
): void {
	aliases.set(alias, settings);
}

function permissionOwner(settings: RuntimeSandboxSettings): RuntimeSandboxSettings {
	return aliases.get(settings) ?? settings;
}
const listeners = new WeakMap<RuntimeSandboxSettings, Set<() => void>>();

export function onRemotePermissionChange(settings: RuntimeSandboxSettings, listener: () => void): () => void {
	settings = permissionOwner(settings);
	let active = listeners.get(settings);
	if (!active) {
		active = new Set();
		listeners.set(settings, active);
	}
	active.add(listener);
	return () => active.delete(listener);
}

export function remotePermissionProfile(settings?: RuntimeSandboxSettings): RemotePermissionProfile {
	return settings ? (states.get(permissionOwner(settings))?.profile ?? FULL) : FULL;
}

export function initializeRemotePermissionProfile(settings?: RuntimeSandboxSettings): void {
	if (!settings) return;
	settings = permissionOwner(settings);
	if (!states.has(settings)) settings.override("sandbox.enabled", false);
}

export function applyRemotePermissionProfile(
	settings: RuntimeSandboxSettings | undefined,
	profile: RemotePermissionProfile,
): void {
	if (!settings) return;
	settings = permissionOwner(settings);
	if (profile.approvalPolicy === "never") {
		states.delete(settings);
		settings.override("sandbox.enabled", false);
		for (const listener of listeners.get(settings) ?? []) listener();
		return;
	}
	const state: AskState = { profile, readGrants: [], writeGrants: [...profile.sandboxPolicy.writableRoots] };
	states.set(settings, state);
	settings.override("sandbox.enabled", true);
	settings.override("sandbox.allowRead", []);
	settings.override("sandbox.allowWrite", state.writeGrants);
	for (const listener of listeners.get(settings) ?? []) listener();
}

export function isRemoteAsk(settings: RuntimeSandboxSettings): boolean {
	return states.get(permissionOwner(settings))?.profile.approvalPolicy === "on-request";
}

export function grantRemoteSandboxPath(settings: RuntimeSandboxSettings, path: string, access: FenceAccess): void {
	settings = permissionOwner(settings);
	const state = states.get(settings);
	if (state?.profile.approvalPolicy !== "on-request") return;
	const target = access === "write" ? state.writeGrants : state.readGrants;
	if (!target.includes(path)) target.push(path);
	settings.override(access === "write" ? "sandbox.allowWrite" : "sandbox.allowRead", [...target]);
	for (const listener of listeners.get(settings) ?? []) listener();
}
