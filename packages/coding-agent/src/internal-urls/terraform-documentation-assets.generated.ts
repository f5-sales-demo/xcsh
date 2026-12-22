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
				sha256: "64d7539d4850b114d7c4d65bfaded5630a304c79b97912cbda1cc991b06db694",
				size_bytes: 7565729,
			},
			"manifest.json": {
				sha256: "418b8bab7359d53afe43dc78c9bdd4a6e48248b36128aa7a55ee6ed410937f6d",
				size_bytes: 70478861,
			},
			"publication.json": {
				sha256: "d1c4c033fa3de86d4253d41e35f28a5ff2b054ff6b58736a447e9cf6bc0803c1",
				size_bytes: 1382,
			},
			"registry-documentation.tar.gz": {
				sha256: "8dc572310e731147a28f860d75a9b1e04bf64c24087708ca5109434b83a11eda",
				size_bytes: 9982254,
			},
			"registry-manifest.json": {
				sha256: "4120ef5e8cc4a9ed9b0cb0c0256cfa04ef68d2f5fcb1b68385be209c1a73b617",
				size_bytes: 237499,
			},
			"registry-projection-manifest.json": {
				sha256: "581badafac5bcd5911c57a84d7516298850e5b7da4797adff0bd35405ce90d1d",
				size_bytes: 276722,
			},
			SHA256SUMS: { sha256: "14ea3e71fcf2fb4d26779ab87ead101049a833286f105f6bd6bf608488e6a1dd", size_bytes: 723 },
			"terraform-docs.tar.gz": {
				sha256: "68e0b5510ad97f0a057caedf81dd9e54c36f8f115007d19ceb94b3c3a805d48c",
				size_bytes: 9857727,
			},
		},
		document_count: 16403,
		provider_schema_digest: "sha256:e62318985676da5dc8f5d2d35ccc26c58c5f11f463e5627995ce95f8658f6b43",
		provider_version: "v15.17.22",
		release_tag: "documentation-v15.17.22",
		retrieval_metadata_version: 1,
		schema_version: 2,
		source_commit: "5cf845bd4736d6901ac87a346cb526a9af983114",
		source_repository: "f5-sales-demo/terraform-provider-xcsh",
		source_root: "documentation",
		spec_pin_digest: "sha256:b750ce4b9c0ad9c90dad992a893773bacfb3aeff7598bc37194f3037f353c949",
		receipt_sha256: "d1c4c033fa3de86d4253d41e35f28a5ff2b054ff6b58736a447e9cf6bc0803c1",
		index: {
			sha256: "29e9e0d44308000a051c0f8c944b0c2cac8f6e0b30c7ec1de015648ad190f49b",
			size_bytes: 668291072,
			gzip_sha256: "26615fcb91253f792c4e6ac39786af486f6782253baab31aa27cbc4f1fabc821",
			gzip_size_bytes: 62677826,
		},
	},
} satisfies TerraformEmbeddedAssets;
