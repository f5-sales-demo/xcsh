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
				sha256: "ba65fdff01aaf4a1a7ae7dfd849c8e11ea9949bd84b61ded67a3a9eb1700cba1",
				size_bytes: 7565729,
			},
			"manifest.json": {
				sha256: "eebf70134ef5def38169b0035df4e57bbd868535e4441aecc5dadf5c5df43f7c",
				size_bytes: 70478861,
			},
			"publication.json": {
				sha256: "dd7305bfc5dee4e9834970c0dca77282c47c34a0563e50d4934bccdc9d2146b7",
				size_bytes: 1382,
			},
			"registry-documentation.tar.gz": {
				sha256: "8dc572310e731147a28f860d75a9b1e04bf64c24087708ca5109434b83a11eda",
				size_bytes: 9982254,
			},
			"registry-manifest.json": {
				sha256: "4fad5b015f587a1eb539cad7ab5b13746bd6c142b4c9c04d120d653882e058ee",
				size_bytes: 237499,
			},
			"registry-projection-manifest.json": {
				sha256: "581badafac5bcd5911c57a84d7516298850e5b7da4797adff0bd35405ce90d1d",
				size_bytes: 276722,
			},
			SHA256SUMS: { sha256: "fcff45c643b414e0219db2f3cf31fade5c96490d01c4ef1c596d44e614c49881", size_bytes: 723 },
			"terraform-docs.tar.gz": {
				sha256: "68e0b5510ad97f0a057caedf81dd9e54c36f8f115007d19ceb94b3c3a805d48c",
				size_bytes: 9857727,
			},
		},
		document_count: 16403,
		provider_schema_digest: "sha256:e62318985676da5dc8f5d2d35ccc26c58c5f11f463e5627995ce95f8658f6b43",
		provider_version: "v15.17.16",
		release_tag: "documentation-v15.17.16",
		retrieval_metadata_version: 1,
		schema_version: 2,
		source_commit: "872731805dea45789ceb19727b3dd4038d885cf3",
		source_repository: "f5-sales-demo/terraform-provider-xcsh",
		source_root: "documentation",
		spec_pin_digest: "sha256:b750ce4b9c0ad9c90dad992a893773bacfb3aeff7598bc37194f3037f353c949",
		receipt_sha256: "dd7305bfc5dee4e9834970c0dca77282c47c34a0563e50d4934bccdc9d2146b7",
		index: {
			sha256: "ca18b25982710df89888ad6b3d971fd42beab29c6e0bd1fff0e61abb1a36d999",
			size_bytes: 668291072,
			gzip_sha256: "485c1208f4ec54550d413386f901409239fb91469468901cc63e01043fa25371",
			gzip_size_bytes: 63346567,
		},
	},
} satisfies TerraformEmbeddedAssets;
