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
				sha256: "51985e268c415d7962228eb208bdaec09c00dc7c5364595dce69aca8f39b2211",
				size_bytes: 7565729,
			},
			"manifest.json": {
				sha256: "6a46f4958d4a5297ac575d65d82230946bc6cf6b694d26b785dbb9b7c9ef4fe5",
				size_bytes: 70478861,
			},
			"publication.json": {
				sha256: "0d5e48f217049fc1b7e3b881671b85e8af2fa643fdc7dac6143487599a68946f",
				size_bytes: 1382,
			},
			"registry-documentation.tar.gz": {
				sha256: "8dc572310e731147a28f860d75a9b1e04bf64c24087708ca5109434b83a11eda",
				size_bytes: 9982254,
			},
			"registry-manifest.json": {
				sha256: "3619df255baeb1e8776dda9ff64d2a4f67d66149c9a2687cd0a7f30e7c160e65",
				size_bytes: 237499,
			},
			"registry-projection-manifest.json": {
				sha256: "581badafac5bcd5911c57a84d7516298850e5b7da4797adff0bd35405ce90d1d",
				size_bytes: 276722,
			},
			SHA256SUMS: { sha256: "dfc21ad9fd612388fa94572b522b1fbb7b74b8362754caa05a2a2fa1f1f08ace", size_bytes: 723 },
			"terraform-docs.tar.gz": {
				sha256: "68e0b5510ad97f0a057caedf81dd9e54c36f8f115007d19ceb94b3c3a805d48c",
				size_bytes: 9857727,
			},
		},
		document_count: 16403,
		provider_schema_digest: "sha256:e62318985676da5dc8f5d2d35ccc26c58c5f11f463e5627995ce95f8658f6b43",
		provider_version: "v15.17.18",
		release_tag: "documentation-v15.17.18",
		retrieval_metadata_version: 1,
		schema_version: 2,
		source_commit: "b42c4baced057b69bc86bded0ff5e554fec72ad2",
		source_repository: "f5-sales-demo/terraform-provider-xcsh",
		source_root: "documentation",
		spec_pin_digest: "sha256:b750ce4b9c0ad9c90dad992a893773bacfb3aeff7598bc37194f3037f353c949",
		receipt_sha256: "0d5e48f217049fc1b7e3b881671b85e8af2fa643fdc7dac6143487599a68946f",
		index: {
			sha256: "be36dc9c347c53ffd86ea2cbd48eb4ee3f86f516fb781240908d3687bc609b11",
			size_bytes: 668291072,
			gzip_sha256: "b9d227d4e5684cf82a731677f6809d9d3168efc508e0174eb264024129760be3",
			gzip_size_bytes: 63346591,
		},
	},
} satisfies TerraformEmbeddedAssets;
