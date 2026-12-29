import { dirname, resolve } from "node:path";
import { VERSION } from "@f5-sales-demo/pi-utils";
import { BUILD_INFO } from "../../internal-urls/build-info.generated";
import { checkFingerprint, type DeploymentCheck, parseDeploymentScenario, readDeploymentJson } from "./scenario";
import { ChromeDiagnosticsSession } from "./session";

type PageEvidence = Awaited<ReturnType<ChromeDiagnosticsSession["captureDeploymentPage"]>>;
type Observed = boolean | number | string;
type Outcome = "pass" | "fail" | "inconclusive";

type BaselineCheck = { fingerprint: string; observed: Observed };

async function readBaseline(filename: string, signal: AbortSignal) {
	const input = await readDeploymentJson(filename, signal);
	if (
		!input ||
		typeof input !== "object" ||
		!("schemaVersion" in input) ||
		input.schemaVersion !== 1 ||
		!("phase" in input) ||
		input.phase !== "baseline" ||
		!("checks" in input) ||
		!Array.isArray(input.checks) ||
		input.checks.length > 512
	)
		throw new Error("Choose a Chrome deployment baseline report.");
	const checks = new Map<string, BaselineCheck>();
	const ids = new Set<string>();
	for (const check of input.checks) {
		if (
			!check ||
			typeof check.id !== "string" ||
			ids.has(check.id) ||
			typeof check.fingerprint !== "string" ||
			!/^[a-f0-9]{64}$/.test(check.fingerprint)
		)
			throw new Error("Invalid Chrome deployment baseline check.");
		ids.add(check.id);
		if (check.outcome === "inconclusive") continue;
		const observed: unknown = check.observed;
		if (
			(typeof observed !== "number" || !Number.isFinite(observed)) &&
			typeof observed !== "boolean" &&
			(typeof observed !== "string" || observed.length > 768)
		)
			throw new Error("Invalid Chrome deployment baseline observation.");
		checks.set(check.id, { fingerprint: check.fingerprint, observed });
	}
	return checks;
}

export async function loadChromeDeployment(filename: string, signal: AbortSignal) {
	const scenario = parseDeploymentScenario(await readDeploymentJson(filename, signal));
	const baseline = scenario.baseline
		? await readBaseline(resolve(dirname(filename), scenario.baseline), signal)
		: undefined;
	return { scenario, baseline };
}

function observation(check: DeploymentCheck, evidence: PageEvidence): Observed | undefined {
	const { capture, document } = evidence;
	const { entries, events, omissions } = capture;
	if (capture.state !== "complete") return;
	// Use the committed main frame so iframe document entries cannot satisfy navigation checks.
	const documents = entries.filter(row => row.type === "Document" && row.frame === document?.frameId);
	const last = documents.at(-1);
	const finished = last?.finished && last.status > 0 && !last.failure ? last : undefined;
	const completeNetwork =
		!omissions.has("Some requests did not finish during capture") &&
		!omissions.has("Independent frame or worker target traffic was outside the page CDP session") &&
		!omissions.has("Document load was not confirmed");
	const completeEvents = completeNetwork && !omissions.has("Console and browser issue limit reached");
	switch (check.metric) {
		case "documentStatus":
			return finished?.status;
		case "finalPath":
			return finished && document?.url ? new URL(document.url).pathname : undefined;
		case "redirectCount":
			return finished ? documents.filter(row => row.redirect).length : undefined;
		case "requestCount":
			return completeNetwork ? entries.length : undefined;
		case "failedRequests":
			return completeNetwork ? entries.filter(row => row.failure || row.status >= 400).length : undefined;
		case "cacheHits":
			return completeNetwork ? entries.filter(row => row.cache).length : undefined;
		case "durationMs":
			return finished && finished.duration >= 0 ? finished.duration : undefined;
		case "consoleErrors":
			return completeEvents
				? events.filter(
						row =>
							row.source === "exception" ||
							(row.source === "console" && /(?:^| \/ )(?:error|assert)(?:$| \/ )/.test(row.code)),
					).length
				: undefined;
		case "browserIssues":
			return completeEvents && !omissions.has("Chrome browser issues unavailable")
				? events.filter(row => row.source === "issue").length
				: undefined;
		case "tlsProtocol":
			return finished?.security?.protocol;
		case "securityHeader":
			return finished?.responseHeaders.some(header => header.name === check.target);
		case "scriptCount":
			return completeNetwork
				? new Set(entries.filter(row => row.type === "Script").map(row => row.url)).size
				: undefined;
		case "scriptPresent":
			return completeNetwork
				? entries.some(
						row =>
							row.type === "Script" &&
							row.url === capture.origin + check.target &&
							row.finished &&
							row.status >= 200 &&
							row.status < 400 &&
							!row.failure,
					)
				: undefined;
		case "domCount":
			return document?.dom?.[check.target!];
		case "axCount":
			return document?.roles ? (document.roles.get(check.target!) ?? 0) : undefined;
		case "localStorageCount":
			return document?.localStorage;
		case "sessionStorageCount":
			return document?.sessionStorage;
		case "cacheStorageCount":
			return document?.caches;
		case "csd":
			return evidence.csd?.conclusion === "browser-and-windowed-xc-inventory-observed" ? true : undefined;
	}
}

export async function verifyChromeDeployment(
	input: Awaited<ReturnType<typeof loadChromeDeployment>>,
	settings: ConstructorParameters<typeof ChromeDiagnosticsSession>[0],
	signal: AbortSignal,
) {
	const { scenario, baseline } = input;
	const checks = [];
	const evidence = [];
	const browsers = new Set<string>();
	for (const entry of scenario.paths) {
		const deadline = AbortSignal.any([signal, AbortSignal.timeout(scenario.timeoutMs ?? 25_000)]);
		const areas = new Set<"dom" | "accessibility" | "storage">();
		for (const { metric } of entry.checks) {
			if (metric === "domCount") areas.add("dom");
			if (metric === "axCount") areas.add("accessibility");
			if (metric.endsWith("StorageCount")) areas.add("storage");
		}
		let page: PageEvidence | undefined;
		let unavailable: string | undefined;
		if (!deadline.aborted) {
			try {
				page = await new ChromeDiagnosticsSession(settings).captureDeploymentPage({
					origin: scenario.origin,
					path: entry.path,
					settleMs: scenario.settleMs ?? 250,
					areas,
					csd: entry.checks.some(check => check.metric === "csd"),
					exportHar: scenario.exportHar ?? false,
					signal: deadline,
				});
			} catch {
				unavailable = "Chrome could not complete observation. Check browser setup and the scenario timeout.";
			}
		}
		if (page) {
			browsers.add(page.capture.browser);
			evidence.push({
				path: entry.path,
				...page.capture.summary(),
				scripts: [...new Set(page.capture.entries.filter(row => row.type === "Script").map(row => row.url))]
					.sort()
					.slice(0, 40),
				har: page.artifact,
				csd: page.csd && {
					observation: page.csd.observation,
					browser: page.csd.browser,
					conclusion: page.csd.conclusion,
					reason: "reason" in page.csd ? page.csd.reason : undefined,
					protectedDomainVerified:
						"xc" in page.csd && page.csd.xc && "protectedDomainRegistration" in page.csd.xc
							? page.csd.xc.protectedDomainRegistration === "verified"
							: false,
					windowedScriptCount:
						"xc" in page.csd && page.csd.xc && "telemetry" in page.csd.xc
							? page.csd.xc.telemetry?.scriptCount
							: undefined,
				},
			});
		}
		for (const check of entry.checks) {
			const fingerprint = checkFingerprint(scenario.origin, entry.path, check, scenario);
			const observed = page ? observation(check, page) : undefined;
			const previous = baseline?.get(check.id);
			const comparable =
				previous?.fingerprint === fingerprint &&
				observed !== undefined &&
				typeof previous.observed === typeof observed;
			const comparison = baseline
				? comparable
					? previous.observed === observed
						? "same"
						: "changed"
					: "unavailable"
				: undefined;
			const expected = check.expect;
			let outcome: Outcome = "inconclusive";
			let reason: string | undefined;
			if (signal.aborted || (deadline.aborted && observed === undefined)) {
				reason = signal.aborted ? "Verification cancelled" : "Observation deadline exceeded";
			} else if (observed === undefined) {
				reason =
					unavailable ??
					(check.metric === "csd"
						? "Verified domain binding and timestamped browser and XC telemetry are required"
						: "Observation unavailable or incomplete");
			} else if ("equals" in expected) {
				outcome = observed === expected.equals ? "pass" : "fail";
			} else if ("atMost" in expected) {
				outcome = typeof observed === "number" && observed <= expected.atMost ? "pass" : "fail";
			} else if (!baseline && scenario.phase === "baseline") {
				outcome = "pass";
			} else if (comparison === "same" || comparison === "changed") {
				outcome = comparison === "same" ? "pass" : "fail";
			} else {
				reason = "Matching baseline observation unavailable";
			}
			checks.push({
				id: check.id,
				path: entry.path,
				metric: check.metric,
				target: check.target,
				required: check.required,
				expected,
				observed: observed ?? null,
				outcome,
				reason,
				comparison,
				fingerprint,
				evidence: page?.capture.id,
			});
		}
	}
	return {
		schemaVersion: 1,
		phase: scenario.phase,
		origin: scenario.origin,
		artifacts: {
			xcsh: VERSION,
			commit: BUILD_INFO.commit,
			dirty: BUILD_INFO.dirty,
			browsers: [...browsers],
			har: "1.2",
		},
		accepted: !signal.aborted && checks.every(check => !check.required || check.outcome === "pass"),
		checks,
		evidence,
	};
}
