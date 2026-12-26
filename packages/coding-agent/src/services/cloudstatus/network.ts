import { readStreamCappedText } from "@f5-sales-demo/pi-utils";
import { bundledOneShotPython } from "../../ipy/bundled-python";
import { embeddedPythonPayload } from "../../ipy/python-payload";
import { validateMapLocationV1 } from "../../map/types";
import collector from "./network_lookup.py" with { type: "text" };
import { object } from "./statuspage";

export const networkOperations = [
	"edges",
	"location",
	"locations",
	"inspect",
	"route",
	"peering",
	"path",
	"map",
] as const;
export type NetworkOperation = (typeof networkOperations)[number];

export async function collectNetwork(operation: NetworkOperation, query: string, signal?: AbortSignal) {
	const runtime = embeddedPythonPayload() ? (await bundledOneShotPython()).executable : Bun.which("python3");
	if (!runtime) throw new Error("Cloudstatus network investigations require Python 3.9 or newer.");
	const bound = AbortSignal.timeout(120_000);
	const combined = signal ? AbortSignal.any([bound, signal]) : bound;
	combined.throwIfAborted();
	const args = operation === "map" ? ["locations", "--format", "map-v1"] : [operation];
	const processChild = Bun.spawn([runtime, "-I", "-B", "-", ...args, "--", query], {
		env: {
			PATH: process.env.PATH ?? "",
			SSL_CERT_FILE: process.env.SSL_CERT_FILE,
			SSL_CERT_DIR: process.env.SSL_CERT_DIR,
			LANG: process.env.LANG,
		},
		stdin: new Blob([collector]),
		stdout: "pipe",
		stderr: "ignore",
		signal: combined,
	});
	try {
		const [output, code] = await Promise.all([
			readStreamCappedText(processChild.stdout, { maxBytes: 2 * 1024 * 1024, signal: combined }),
			processChild.exited,
		]);
		combined.throwIfAborted();
		if (!output) throw new Error(`Cloudstatus collector exited with code ${code}.`);
		const report = object(JSON.parse(output));
		if (!["complete", "partial", "unavailable", "invalid"].includes(String(report.status)))
			throw new Error("Cloudstatus collector returned an invalid report.");
		if (operation === "map" && report.schema !== "cloudstatus.locations/v1")
			throw new Error("Cloudstatus collector returned an invalid map report.");
		const locations =
			operation === "map" && Array.isArray(report.map_locations)
				? report.map_locations.map(validateMapLocationV1)
				: undefined;
		return { report, locations };
	} finally {
		if (processChild.exitCode === null) {
			processChild.kill();
			await processChild.exited;
		}
	}
}
