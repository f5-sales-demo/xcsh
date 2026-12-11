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
				sha256: "7f65a6882379ce5da01039c044f35e51bbacdf531f4e29921e7c29356f021df6",
				size_bytes: 7565729,
			},
			"manifest.json": {
				sha256: "b6d4591bb11010c521b1df1eeaa04205948f0bae6998e5e6a2cc4fb0f7ad6b6b",
				size_bytes: 70478861,
			},
			"publication.json": {
				sha256: "5b7a9b5f17c60ef9d91d2ba5ff5073e3a83312f70af5796f91b10deccc75f8b3",
				size_bytes: 1382,
			},
			"registry-documentation.tar.gz": {
				sha256: "8dc572310e731147a28f860d75a9b1e04bf64c24087708ca5109434b83a11eda",
				size_bytes: 9982254,
			},
			"registry-manifest.json": {
				sha256: "931c5cda7e1d506c4bf68009d783aae74059f6417ca7ec83c652761a66ea13e5",
				size_bytes: 237499,
			},
			"registry-projection-manifest.json": {
				sha256: "581badafac5bcd5911c57a84d7516298850e5b7da4797adff0bd35405ce90d1d",
				size_bytes: 276722,
			},
			SHA256SUMS: { sha256: "684eb6e97ad43bc6ca63749894a3fc6517d09bfde5593f28a52c695a65751095", size_bytes: 723 },
			"terraform-docs.tar.gz": {
				sha256: "68e0b5510ad97f0a057caedf81dd9e54c36f8f115007d19ceb94b3c3a805d48c",
				size_bytes: 9857727,
			},
		},
		document_count: 16403,
		provider_schema_digest: "sha256:e62318985676da5dc8f5d2d35ccc26c58c5f11f463e5627995ce95f8658f6b43",
		provider_version: "v15.17.17",
		release_tag: "documentation-v15.17.17",
		retrieval_metadata_version: 1,
		schema_version: 2,
		source_commit: "ff5278c843ae82eed7108d15566b312aedb3266f",
		source_repository: "f5-sales-demo/terraform-provider-xcsh",
		source_root: "documentation",
		spec_pin_digest: "sha256:b750ce4b9c0ad9c90dad992a893773bacfb3aeff7598bc37194f3037f353c949",
		receipt_sha256: "5b7a9b5f17c60ef9d91d2ba5ff5073e3a83312f70af5796f91b10deccc75f8b3",
		index: {
			sha256: "b739f90580dfdafa04c1317af9909b887a00282f9f22f6963e4d407fb3fc83ef",
			size_bytes: 668291072,
			gzip_sha256: "bead6b29edcf9bcc17ddf9e208b6c6bc495af6cdfac2f4151a5152cfaa2b9241",
			gzip_size_bytes: 63346546,
		},
	},
} satisfies TerraformEmbeddedAssets;
