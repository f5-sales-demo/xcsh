/** Navigation hints projected from the canonical documentation corpus. */
export interface CanonicalTerraformIndex {
	readonly schema_version: 1;
	readonly provider: string;
	readonly providerTag?: string;
	readonly providerCommit?: string;
	readonly pages: ReadonlyArray<{
		id: string;
		title: string;
		summary: string;
		category: string;
		provider_name: string;
		provider_type: string;
		role: string;
		source_url: string;
		body_sha256: string;
	}>;
}

export function isCanonicalTerraformIndex(value: unknown): value is CanonicalTerraformIndex {
	return (
		typeof value === "object" &&
		value !== null &&
		"schema_version" in value &&
		value.schema_version === 1 &&
		"provider" in value &&
		typeof value.provider === "string" &&
		"pages" in value &&
		Array.isArray(value.pages)
	);
}
