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
				sha256: "ecc5dc047bd2a7aa3666602feb0f0298525f51217ee1eec12ce009a1e61923b3",
				size_bytes: 7565729,
			},
			"manifest.json": {
				sha256: "96359a9d7cfa84236db3db45464268421af1c49b36f304051e21f14304d366db",
				size_bytes: 70478861,
			},
			"publication.json": {
				sha256: "75ec49e277cfd1b39cf9e52508eac54add2b03e30aabc5187ee8107e69bec8d5",
				size_bytes: 1382,
			},
			"registry-documentation.tar.gz": {
				sha256: "8dc572310e731147a28f860d75a9b1e04bf64c24087708ca5109434b83a11eda",
				size_bytes: 9982254,
			},
			"registry-manifest.json": {
				sha256: "f91b9f7510bc1ff8f578441637ae3c61b11a7ccc40cd6a23d2835a5376fc866c",
				size_bytes: 237499,
			},
			"registry-projection-manifest.json": {
				sha256: "581badafac5bcd5911c57a84d7516298850e5b7da4797adff0bd35405ce90d1d",
				size_bytes: 276722,
			},
			SHA256SUMS: { sha256: "ea239e333f4937974da9288535ad56d79d0413c852d600b575f2fa31ffe56c06", size_bytes: 723 },
			"terraform-docs.tar.gz": {
				sha256: "68e0b5510ad97f0a057caedf81dd9e54c36f8f115007d19ceb94b3c3a805d48c",
				size_bytes: 9857727,
			},
		},
		document_count: 16403,
		provider_schema_digest: "sha256:e62318985676da5dc8f5d2d35ccc26c58c5f11f463e5627995ce95f8658f6b43",
		provider_version: "v15.17.19",
		release_tag: "documentation-v15.17.19",
		retrieval_metadata_version: 1,
		schema_version: 2,
		source_commit: "10f2945032cbf249d5549ef3941d554137072ee1",
		source_repository: "f5-sales-demo/terraform-provider-xcsh",
		source_root: "documentation",
		spec_pin_digest: "sha256:b750ce4b9c0ad9c90dad992a893773bacfb3aeff7598bc37194f3037f353c949",
		receipt_sha256: "75ec49e277cfd1b39cf9e52508eac54add2b03e30aabc5187ee8107e69bec8d5",
		index: {
			sha256: "9c3093359b71e83637af5435998be67febf6645f6019be08f8819205c47d247f",
			size_bytes: 668291072,
			gzip_sha256: "0758890534b5bb583acc42d1581a5ed5f405746ae8703c10072c82a393d8d901",
			gzip_size_bytes: 63346578,
		},
	},
} satisfies TerraformEmbeddedAssets;
