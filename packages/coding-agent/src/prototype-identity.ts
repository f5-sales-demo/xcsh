/** Compile-time identity; environment variables cannot turn a release into a prototype. */
export interface PrototypeIdentity {
	schema: 1;
	build_id: string;
	base_commit: string;
	snapshot_sha256: string;
	dirty: boolean;
}

declare const PI_PROTOTYPE_IDENTITY: PrototypeIdentity | null;

export function getPrototypeIdentity(): PrototypeIdentity | null {
	return typeof PI_PROTOTYPE_IDENTITY === "undefined" ? null : PI_PROTOTYPE_IDENTITY;
}
