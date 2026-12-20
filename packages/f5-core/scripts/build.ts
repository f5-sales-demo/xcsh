import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { rolldown } from "rolldown";
import { dts } from "rolldown-plugin-dts";
import { generateSpecification } from "./generate-specification";

const directory = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
generateSpecification();
mkdirSync(path.join(directory, "dist"), { recursive: true });
const entries = ["index", "contexts"] as const;
for (const entry of entries) {
	for (const [format, extension] of [
		["esm", "js"],
		["cjs", "cjs"],
	] as const) {
		const build = await Bun.build({
			entrypoints: [path.join(directory, `src/${entry}.ts`)],
			target: "node",
			format,
			minify: true,
			external: [],
			throw: true,
		});
		if (!build.success || build.outputs.length !== 1)
			throw new Error(`Core ${entry} bundle did not produce one standalone artifact`);
		const text = await build.outputs[0]!.text();
		if (/\bBun\s*\.|from["']bun(?::[^"']*)?["']|require\(["']bun(?::[^"']*)?["']\)/.test(text))
			throw new Error(`Core ${entry} bundle contains a Bun runtime dependency`);
		writeFileSync(path.join(directory, `dist/${entry}.${extension}`), text);
	}
}
// Emit with the workspace compiler, then bundle the emitted declarations with Oxc.
// Declaration input avoids a second compiler and keeps both module formats standalone.
const declarationDirectory = mkdtempSync(path.join(os.tmpdir(), "xcsh-core-declarations-"));
try {
	execFileSync(
		path.resolve(directory, "../../node_modules/.bin/tsc"),
		["-p", "tsconfig.declarations.json", "--outDir", declarationDirectory],
		{ cwd: directory, stdio: "inherit" },
	);
	for (const entry of entries) {
		const bundle = await rolldown({
			input: path.join(declarationDirectory, `packages/f5-core/src/${entry}.d.ts`),
			plugins: [dts({ dtsOnly: true, generator: "oxc", tsconfig: false })],
			resolve: {
				alias: {
					...Object.fromEntries(
						["dirs", "xcsh-auth", "xcsh-profile", "xcsh-env-names"].map(module => [
							`@f5-sales-demo/pi-utils/${module}`,
							path.join(declarationDirectory, `packages/utils/src/${module}.d.ts`),
						]),
					),
					"@f5-sales-demo/pi-resource-management": path.join(
						declarationDirectory,
						"packages/resource-management/src/index.d.ts",
					),
				},
			},
			onwarn(warning) {
				throw new Error(`Declaration bundling warning: ${warning.message}`);
			},
		});
		try {
			const { output } = await bundle.generate({ format: "es" });
			if (output.length !== 1 || output[0]?.type !== "chunk") {
				throw new Error("Core declarations did not produce one standalone artifact");
			}
			const declarations = output[0].code;
			if (/["']@f5-sales-demo\/(?:pi-resource-management|pi-utils\/[^"']+)["']/.test(declarations)) {
				throw new Error("Public declarations must be self-contained");
			}
			writeFileSync(path.join(directory, `dist/${entry}.d.ts`), declarations);
			writeFileSync(path.join(directory, `dist/${entry}.d.cts`), declarations);
		} finally {
			await bundle.close();
		}
	}
} finally {
	rmSync(declarationDirectory, { recursive: true, force: true });
}
const receiptText = readFileSync(path.join(directory, "src/api-spec-index.generated.ts"), "utf8");
const receipt = /export const SPECIFICATION_RECEIPT = ([\s\S]+) as const;/.exec(receiptText)?.[1];
if (!receipt) throw new Error("Specification receipt missing");
writeFileSync(path.join(directory, "dist/specification.receipt.json"), `${receipt}\n`);
