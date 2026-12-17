import { createHash } from "node:crypto";
import { lstat, mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { Readable } from "node:stream";
import { getNativesDir } from "@f5-sales-demo/pi-utils";
import { unpackTarGzip } from "../host/tar-gzip";
import workerSource from "./one-shot-worker.py" with { type: "text" };
import { fileSha256, pythonInventory } from "./python-inventory";
import { embeddedPythonPayload, type PythonPayload } from "./python-payload";

export type PythonBackend = "one-shot" | "jupyter";
export interface OneShotRuntime {
	executable: string;
	worker: string;
}

const version = "3.14";
const workerDigest = createHash("sha256").update(workerSource).digest("hex");
const executable = (root: string) =>
	join(root, "python", process.platform === "win32" ? "python.exe" : `bin/python${version}`);

async function verifyWorker(root: string): Promise<OneShotRuntime> {
	const worker = join(root, "worker.py");
	const python = executable(root);
	if (
		!(await lstat(worker)).isFile() ||
		!(await lstat(python)).isFile() ||
		(await fileSha256(worker)) !== workerDigest
	)
		throw Error("xcsh's bundled Python executable or worker failed verification.");
	return { executable: python, worker };
}

async function verifyExtraction(root: string, payload: PythonPayload): Promise<OneShotRuntime> {
	if (!(await lstat(root)).isDirectory()) throw Error("Invalid xcsh Python installation.");
	const actual = await pythonInventory(join(root, "python"));
	if (JSON.stringify(actual) !== JSON.stringify(payload.files))
		throw Error("xcsh's bundled Python files failed verification.");
	return verifyWorker(root);
}

async function useArchive(payload: PythonPayload): Promise<OneShotRuntime> {
	const parent = join(dirname(getNativesDir()), "python-runtime");
	const root = join(parent, `${payload.sha256}-${workerDigest}`);
	try {
		await lstat(root);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		const bytes = await Bun.file(payload.archive).bytes();
		if (createHash("sha256").update(bytes).digest("hex") !== payload.sha256)
			throw Error("xcsh's embedded Python archive failed verification.");
		await mkdir(parent, { recursive: true, mode: 0o700 });
		const stage = await mkdtemp(join(parent, ".stage-"));
		try {
			await unpackTarGzip(Readable.from([bytes]), stage, "python", AbortSignal.timeout(60_000));
			await writeFile(join(stage, "worker.py"), workerSource, { mode: 0o600, flag: "wx" });
			await verifyExtraction(stage, payload);
			try {
				await rename(stage, root);
			} catch (error) {
				if (!["EEXIST", "ENOTEMPTY", "EPERM"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
			}
		} finally {
			await rm(stage, { recursive: true, force: true });
		}
	}
	return verifyExtraction(root, payload);
}

function application(executablePath: string): string | undefined {
	const binaryDir = dirname(executablePath);
	const contents = dirname(binaryDir);
	const app = dirname(contents);
	if (binaryDir.endsWith("/MacOS") && contents.endsWith("/Contents") && app.endsWith(".app")) return app;
}

async function verifyMacApplication(app: string): Promise<void> {
	const check = Bun.spawn(
		[
			"/usr/bin/codesign",
			"--verify",
			"--deep",
			"--strict",
			"-R",
			"anchor apple generic and certificate leaf[field.1.2.840.113635.100.6.1.13] exists",
			app,
		],
		{
			stdin: "ignore",
			stdout: "ignore",
			stderr: "ignore",
			signal: AbortSignal.timeout(20_000),
		},
	);
	if (await check.exited) throw Error("The signed xcsh application failed Python payload verification.");
}

export async function bundledOneShotPython(): Promise<OneShotRuntime> {
	const payload = embeddedPythonPayload();
	if (!payload) throw Error("This xcsh build does not ship one-shot Python.");
	if (process.platform === "darwin") {
		const app = application(await realpath(process.execPath));
		if (app) {
			await verifyMacApplication(app);
			return verifyWorker(join(app, "Contents/Resources/xcsh-python"));
		}
	}
	return useArchive(payload);
}

// Only the container package installs a root-owned Jupyter capability in this location.
const JUPYTER_ROOT = "/opt/xcsh/python-jupyter";
export async function bundledJupyterPython(): Promise<string> {
	if (process.platform !== "linux" || process.env.XCSH_CONTAINER !== "1")
		throw Error("This xcsh distribution does not ship Jupyter.");
	const root = await lstat(JUPYTER_ROOT);
	const receipt = resolve(JUPYTER_ROOT, "inventory.json");
	const stat = await lstat(receipt);
	if (
		!root.isDirectory() ||
		root.uid !== 0 ||
		root.mode & 0o022 ||
		!stat.isFile() ||
		stat.uid !== 0 ||
		stat.mode & 0o022
	)
		throw Error("The packaged Jupyter receipt is untrusted.");
	const manifest: unknown = JSON.parse(await readFile(receipt, "utf8"));
	const files = await pythonInventory(join(JUPYTER_ROOT, "python"));
	if (JSON.stringify(manifest) !== JSON.stringify(files)) throw Error("Packaged Jupyter files failed verification.");
	const python = executable(JUPYTER_ROOT);
	if (!(await lstat(python)).isFile()) throw Error("The packaged Jupyter interpreter is missing.");
	return python;
}

export function pythonBackend(configured: PythonBackend | undefined): PythonBackend {
	return configured ?? (process.env.XCSH_CONTAINER === "1" ? "jupyter" : "one-shot");
}
