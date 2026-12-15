import indexGzipPath from "./.documentation-generated/terraform/terraform-documentation.sqlite.gz" with {
	type: "file",
};
import type { TerraformEmbeddedAssets } from "./terraform-documentation";
export const EMBEDDED_TERRAFORM_DOCUMENTATION = {
	indexGzipPath,
	pin: {
		assets: {
			"canonical-documentation.tar.gz": {
				sha256: "9b29e17ff1dada1cdbc826d78a54f0c86c6390f9df779862d0051145465f1cbd",
				size_bytes: 46322493,
			},
			"canonical-manifest.json": {
				sha256: "793a95513840d5a2e630abb58fb4152e2371eaf2e69abce58915acf14391b44d",
				size_bytes: 7565729,
			},
			"manifest.json": {
				sha256: "be1b12db61d7ba94958e320c685f6eba16498281b6846188105872c731f02d68",
				size_bytes: 70478861,
			},
			"publication.json": {
				sha256: "9351b660615c724335929ca9f143551a1b8e30a8aa01ac081aeadcc015118c51",
				size_bytes: 1382,
			},
			"registry-documentation.tar.gz": {
				sha256: "8dc572310e731147a28f860d75a9b1e04bf64c24087708ca5109434b83a11eda",
				size_bytes: 9982254,
			},
			"registry-manifest.json": {
				sha256: "aecb70ba64a15c3c465ec85db0207b55c6c24fcbdd8a3dcea4b609b312befb59",
				size_bytes: 237499,
			},
			"registry-projection-manifest.json": {
				sha256: "581badafac5bcd5911c57a84d7516298850e5b7da4797adff0bd35405ce90d1d",
				size_bytes: 276722,
			},
			SHA256SUMS: { sha256: "cb5d50c4e1f02ba8671db491b57c40e9267f9c2fa0570d6358dbc8d9b60e6408", size_bytes: 723 },
			"terraform-docs.tar.gz": {
				sha256: "68e0b5510ad97f0a057caedf81dd9e54c36f8f115007d19ceb94b3c3a805d48c",
				size_bytes: 9857727,
			},
		},
		document_count: 16403,
		provider_schema_digest: "sha256:e62318985676da5dc8f5d2d35ccc26c58c5f11f463e5627995ce95f8658f6b43",
		provider_version: "v15.17.20",
		release_tag: "documentation-v15.17.20",
		retrieval_metadata_version: 1,
		schema_version: 2,
		source_commit: "8394daeca2f47ccfd86df786aae68918b47c2ebc",
		source_repository: "f5-sales-demo/terraform-provider-xcsh",
		source_root: "documentation",
		spec_pin_digest: "sha256:b750ce4b9c0ad9c90dad992a893773bacfb3aeff7598bc37194f3037f353c949",
		receipt_sha256: "9351b660615c724335929ca9f143551a1b8e30a8aa01ac081aeadcc015118c51",
		index: {
			sha256: "45d375c4aa5d5849cc6fdf3b721d3b8249a69577d61d7758140e82a997518e68",
			size_bytes: 668291072,
			gzip_sha256: "348edbffd0f66f7ec894892e3cc43d08d4915561e2da481a6a607172751a7786",
			gzip_size_bytes: 63346552,
		},
	},
} satisfies TerraformEmbeddedAssets;
