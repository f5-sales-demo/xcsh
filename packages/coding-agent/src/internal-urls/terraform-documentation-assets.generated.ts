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
				sha256: "de8e899f86e5eb0b41b4b378c76c59bd34d6b7061c561ad9d522b5c8cb9914a5",
				size_bytes: 7565729,
			},
			"manifest.json": {
				sha256: "706d4e509608af800f6ff7dafd66accdb145f71de8c3d5aedff1be2773fed04a",
				size_bytes: 70478861,
			},
			"publication.json": {
				sha256: "1086b098e276e4e7a85cf2909f942fef92ffd958ca1cce27f498894cb0edd4d8",
				size_bytes: 1382,
			},
			"registry-documentation.tar.gz": {
				sha256: "8dc572310e731147a28f860d75a9b1e04bf64c24087708ca5109434b83a11eda",
				size_bytes: 9982254,
			},
			"registry-manifest.json": {
				sha256: "b83a8ddb5e9e47d5309e32cb64c069e358e596a9dbbab9aad16295863a5a3073",
				size_bytes: 237499,
			},
			"registry-projection-manifest.json": {
				sha256: "581badafac5bcd5911c57a84d7516298850e5b7da4797adff0bd35405ce90d1d",
				size_bytes: 276722,
			},
			SHA256SUMS: { sha256: "33c00883b8a52a5bf17fd492312659476678c2e41836d5f645ba5cf86be78f3a", size_bytes: 723 },
			"terraform-docs.tar.gz": {
				sha256: "68e0b5510ad97f0a057caedf81dd9e54c36f8f115007d19ceb94b3c3a805d48c",
				size_bytes: 9857727,
			},
		},
		document_count: 16403,
		provider_schema_digest: "sha256:e62318985676da5dc8f5d2d35ccc26c58c5f11f463e5627995ce95f8658f6b43",
		provider_version: "v15.17.13",
		release_tag: "documentation-v15.17.13",
		retrieval_metadata_version: 1,
		schema_version: 2,
		source_commit: "2119544d071c4f8c55066353db75d7d17fcc3ffd",
		source_repository: "f5-sales-demo/terraform-provider-xcsh",
		source_root: "documentation",
		spec_pin_digest: "sha256:b750ce4b9c0ad9c90dad992a893773bacfb3aeff7598bc37194f3037f353c949",
		receipt_sha256: "1086b098e276e4e7a85cf2909f942fef92ffd958ca1cce27f498894cb0edd4d8",
		index: {
			sha256: "49631ba966296de7774b939742fd5a9044be6ef69a70da487ba9f34da2092710",
			size_bytes: 668291072,
			gzip_sha256: "4005c0bba81bcfc10f33f7faa179810c2771c568516a301acf64d693dfc8385d",
			gzip_size_bytes: 63346570,
		},
	},
} satisfies TerraformEmbeddedAssets;
