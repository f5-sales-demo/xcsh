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
				sha256: "d726e034c608ba579af346e3fe402636279a751833dbb91a7c3998ad1973589c",
				size_bytes: 7565729,
			},
			"manifest.json": {
				sha256: "700df26cddd5c66d72158ebf1d3fd2296edd58c3678076f193258e0ef46d94ba",
				size_bytes: 70478861,
			},
			"publication.json": {
				sha256: "f5749ee69e7c27a764ee564b35d8537d5cef468945bf383bd875949071ba457d",
				size_bytes: 1382,
			},
			"registry-documentation.tar.gz": {
				sha256: "8dc572310e731147a28f860d75a9b1e04bf64c24087708ca5109434b83a11eda",
				size_bytes: 9982254,
			},
			"registry-manifest.json": {
				sha256: "345b89364e2004414e90f91570f0b63f683266fa3b84fc0bc0d94e4d02e76b86",
				size_bytes: 237499,
			},
			"registry-projection-manifest.json": {
				sha256: "581badafac5bcd5911c57a84d7516298850e5b7da4797adff0bd35405ce90d1d",
				size_bytes: 276722,
			},
			SHA256SUMS: { sha256: "5716139bf21e1e9fb25fcb2203e72acfa56d87fe43edf5df58e89a2d60d3694b", size_bytes: 723 },
			"terraform-docs.tar.gz": {
				sha256: "68e0b5510ad97f0a057caedf81dd9e54c36f8f115007d19ceb94b3c3a805d48c",
				size_bytes: 9857727,
			},
		},
		document_count: 16403,
		provider_schema_digest: "sha256:e62318985676da5dc8f5d2d35ccc26c58c5f11f463e5627995ce95f8658f6b43",
		provider_version: "v15.17.23",
		release_tag: "documentation-v15.17.23",
		retrieval_metadata_version: 1,
		schema_version: 2,
		source_commit: "67402d8be851406c01e518e0c37305466a3f3ee0",
		source_repository: "f5-sales-demo/terraform-provider-xcsh",
		source_root: "documentation",
		spec_pin_digest: "sha256:b750ce4b9c0ad9c90dad992a893773bacfb3aeff7598bc37194f3037f353c949",
		receipt_sha256: "f5749ee69e7c27a764ee564b35d8537d5cef468945bf383bd875949071ba457d",
		index: {
			sha256: "15e0ef9da301cd6afe6559dfb82e0916b6899074db9c3ea0b610b323999d680f",
			size_bytes: 668291072,
			gzip_sha256: "70235cd9cca3863360537ca1479844dbee22bc8bd52e38d269ffcc318983f276",
			gzip_size_bytes: 62677831,
		},
	},
} satisfies TerraformEmbeddedAssets;
