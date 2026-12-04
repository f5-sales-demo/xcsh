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
				sha256: "3645a389dde45751b3c238dbd904fabff4faa1792607d0e3dbdfc0b89da5dc9a",
				size_bytes: 7565729,
			},
			"manifest.json": {
				sha256: "d4770531b309561a5d0b9466b1eb42d2bf53f5930da434f1d287be3ea8ea0b59",
				size_bytes: 70478861,
			},
			"publication.json": {
				sha256: "24e92bea9352eaffbd7ee8eb2c15f5338e06bda592609071e2f400d6a2791553",
				size_bytes: 1382,
			},
			"registry-documentation.tar.gz": {
				sha256: "8dc572310e731147a28f860d75a9b1e04bf64c24087708ca5109434b83a11eda",
				size_bytes: 9982254,
			},
			"registry-manifest.json": {
				sha256: "7d9b0a9ff26cb5ad9cf9e02577da4b20278f6e2247d314b8549f6962991cec38",
				size_bytes: 237499,
			},
			"registry-projection-manifest.json": {
				sha256: "581badafac5bcd5911c57a84d7516298850e5b7da4797adff0bd35405ce90d1d",
				size_bytes: 276722,
			},
			SHA256SUMS: { sha256: "0b0d6faa05bb124dc170f9ddd3d12e715345899558b37b19223ef363c0c763b6", size_bytes: 723 },
			"terraform-docs.tar.gz": {
				sha256: "68e0b5510ad97f0a057caedf81dd9e54c36f8f115007d19ceb94b3c3a805d48c",
				size_bytes: 9857727,
			},
		},
		document_count: 16403,
		provider_schema_digest: "sha256:e62318985676da5dc8f5d2d35ccc26c58c5f11f463e5627995ce95f8658f6b43",
		provider_version: "v15.17.15",
		release_tag: "documentation-v15.17.15",
		retrieval_metadata_version: 1,
		schema_version: 2,
		source_commit: "72a376ef18751e15a12496ce16967ac90ecbb0be",
		source_repository: "f5-sales-demo/terraform-provider-xcsh",
		source_root: "documentation",
		spec_pin_digest: "sha256:b750ce4b9c0ad9c90dad992a893773bacfb3aeff7598bc37194f3037f353c949",
		receipt_sha256: "24e92bea9352eaffbd7ee8eb2c15f5338e06bda592609071e2f400d6a2791553",
		index: {
			sha256: "32fcef2a6afee0d8ee881eb9b052ef598f07f99fb74a888f103e7f3729c061d6",
			size_bytes: 668291072,
			gzip_sha256: "eca81cc9de426be439e97c92f5a618c62013da39107d0cd5deb490f8ffa57f96",
			gzip_size_bytes: 63346576,
		},
	},
} satisfies TerraformEmbeddedAssets;
