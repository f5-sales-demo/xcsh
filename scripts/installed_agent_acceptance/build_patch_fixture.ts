/** Compile a test executable whose catalog admits one additional named PATCH route. */
import path from "node:path";
import type { BunPlugin } from "bun";
import { markitNativeBundlePlugin } from "../markit-native-bundle";
import { withPythonBundle } from "../python-bundle";

const output = process.argv[2];
if (!output || !path.isAbsolute(output) || (await Bun.file(output).exists())) {
	throw new Error("Supply an unused absolute path for the fixture executable");
}

const root = path.resolve(import.meta.dir, "../..");
const catalogPath = path.join(root, "packages/coding-agent/src/internal-urls/api-spec-index.generated.ts");
const endpoint = "/api/config/namespaces/{namespace}/healthchecks/{name}";
const schemaFixture = {
	paths: {
		[endpoint]: {
			get: { responses: { "404": { description: "Fixture is absent" } } },
			patch: {
				requestBody: {
					content: {
						"application/json": {
							schema: {
								type: "object",
								properties: {
									metadata: {
										type: "object",
										properties: { name: { type: "string" }, namespace: { type: "string" } },
									},
									spec: { type: "object", properties: { timeout: { type: "integer" } } },
								},
							},
						},
					},
				},
			},
		},
	},
	components: { schemas: {} },
};
const catalog: BunPlugin = {
	name: "xc-api-patch-fixture-catalog",
	setup(builder) {
		builder.onLoad({ filter: /[/\\]api-spec-index\.generated\.ts$/u }, async ({ path: sourcePath }) => {
			if (sourcePath !== catalogPath) return;
			const source = await Bun.file(sourcePath).text();
			const declaration = /export const API_SPEC_DATA(?::[^=]+)? = \{/u;
			if (!declaration.test(source)) throw new Error("Unable to locate the compiled API catalog initializer");
			return {
				contents: source.replace(
					declaration,
					opening => `${opening}\nxcApiPatchFixture: ${JSON.stringify(schemaFixture)},\n`,
				),
				loader: "ts",
			};
		});
	},
};
const result = await withPythonBundle(process.platform, process.arch, false, python =>
	Bun.build({
		entrypoints: [path.join(root, "packages/coding-agent/src/cli-bootstrap.ts")],
		compile: { outfile: output },
		root,
		plugins: [catalog, python, markitNativeBundlePlugin()],
		external: ["mupdf", "node-llama-cpp", "@node-llama-cpp/*"],
		define: { PI_COMPILED: "true" },
		throw: false,
	}),
);
if (!result.success) {
	for (const log of result.logs) console.error(String(log));
	process.exit(1);
}
