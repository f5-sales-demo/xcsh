#!/usr/bin/env bun

import * as path from "node:path";
import { localVertexCredentials } from "../../../scripts/local-vertex-credentials";
import { markitNativeBundlePlugin } from "../../../scripts/markit-native-bundle";
import { withPythonBundle } from "../../../scripts/python-bundle";
import { vertexBuildDefines } from "../../../scripts/vertex-build-credentials";

const packageRoot = path.resolve(import.meta.dir, "..");
const repoRoot = path.resolve(packageRoot, "../..");
const credentials = await localVertexCredentials();
const vertexEnvironment = credentials
	? {
			XCSH_VERTEX_OAUTH_CLIENT_ID: credentials.clientId,
			XCSH_VERTEX_OAUTH_CLIENT_SECRET: credentials.clientSecret,
		}
	: Bun.env;
const result = await withPythonBundle(process.platform, process.arch, process.env.XCSH_PYTHON_LIBC === "musl", python =>
	Bun.build({
		entrypoints: [path.join(packageRoot, "src", "cli-bootstrap.ts")],
		compile: { outfile: path.join(packageRoot, "dist", "xcsh") },
		root: repoRoot,
		plugins: [python, markitNativeBundlePlugin()],
		external: ["mupdf", "node-llama-cpp", "@node-llama-cpp/*"],
		define: {
			PI_COMPILED: "true",
			...vertexBuildDefines(vertexEnvironment),
		},
		throw: false,
	}),
);

if (!result.success) {
	for (const log of result.logs) console.error(String(log));
	process.exit(1);
}
