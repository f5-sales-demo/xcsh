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
				sha256: "89bfe5a0614911dcb51bf4d829f3e5bc0e979b528bc65885248ddbf036926eb1",
				size_bytes: 7565729,
			},
			"manifest.json": {
				sha256: "ca9cae2809700056ab21b01194be12c76b7033b3259cf1fb6daca08676aeac92",
				size_bytes: 70478861,
			},
			"publication.json": {
				sha256: "9ddd4b550688ac8373771eebf842121d294b4aa52a4f5dd7ebbbaec296257063",
				size_bytes: 1382,
			},
			"registry-documentation.tar.gz": {
				sha256: "8dc572310e731147a28f860d75a9b1e04bf64c24087708ca5109434b83a11eda",
				size_bytes: 9982254,
			},
			"registry-manifest.json": {
				sha256: "0c7a462848cbfd88b9e5c13c80988ddebf302d95a65ee5002f99250edbfb7ee7",
				size_bytes: 237499,
			},
			"registry-projection-manifest.json": {
				sha256: "581badafac5bcd5911c57a84d7516298850e5b7da4797adff0bd35405ce90d1d",
				size_bytes: 276722,
			},
			SHA256SUMS: { sha256: "be33ac2242a9e183e305bbd8f40a82a0a00022be14de6d013abc404ee02275c7", size_bytes: 723 },
			"terraform-docs.tar.gz": {
				sha256: "68e0b5510ad97f0a057caedf81dd9e54c36f8f115007d19ceb94b3c3a805d48c",
				size_bytes: 9857727,
			},
		},
		document_count: 16403,
		provider_schema_digest: "sha256:e62318985676da5dc8f5d2d35ccc26c58c5f11f463e5627995ce95f8658f6b43",
		provider_version: "v15.17.21",
		release_tag: "documentation-v15.17.21",
		retrieval_metadata_version: 1,
		schema_version: 2,
		source_commit: "d4874db521d2c0483f05213a5e1bb4a48f91ed7b",
		source_repository: "f5-sales-demo/terraform-provider-xcsh",
		source_root: "documentation",
		spec_pin_digest: "sha256:b750ce4b9c0ad9c90dad992a893773bacfb3aeff7598bc37194f3037f353c949",
		receipt_sha256: "9ddd4b550688ac8373771eebf842121d294b4aa52a4f5dd7ebbbaec296257063",
		index: {
			sha256: "504eaf456b31daf4b9754202e6cd89fe28c0c16674fd9b0e9dcc793dc9f7714d",
			size_bytes: 668291072,
			gzip_sha256: "bd662f670ada724982a268f010f803859c582a78c82537d4b6a8c57e4fa9f896",
			gzip_size_bytes: 63346563,
		},
	},
} satisfies TerraformEmbeddedAssets;
