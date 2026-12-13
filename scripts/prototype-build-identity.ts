/** Optional input used only by the explicitly invoked prototype compiler. */
export async function prototypeBuildDefines(): Promise<Record<string, string>> {
	const file = process.env.XCSH_PROTOTYPE_IDENTITY_FILE;
	if (!file) return {};
	const value = await Bun.file(file).json();
	if (
		value.schema !== 1 ||
		typeof value.dirty !== "boolean" ||
		!/^\d{8}T\d{6}Z-[0-9a-f]{12}$/.test(value.build_id) ||
		!/^[0-9a-f]{40,64}$/.test(value.base_commit) ||
		!/^[0-9a-f]{64}$/.test(value.snapshot_sha256)
	) {
		throw new Error("Invalid prototype build identity");
	}
	return { PI_PROTOTYPE_IDENTITY: JSON.stringify(value) };
}
