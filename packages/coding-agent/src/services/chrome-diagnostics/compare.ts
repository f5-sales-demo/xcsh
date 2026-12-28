import type { NetworkCapture } from "./evidence";

const limit = 30;

export function compareCaptures(baseline: NetworkCapture, candidate: NetworkCapture, restoration?: NetworkCapture) {
	const captures = [baseline, candidate, ...(restoration ? [restoration] : [])];
	if (captures.some(capture => capture.origin !== baseline.origin))
		throw new Error("Choose captures with the same selected origin.");
	if (captures.some(capture => capture.state === "recording")) throw new Error("Stop each capture before comparing.");
	const scripts = (capture: NetworkCapture) =>
		new Set(capture.entries.filter(row => row.type === "Script").map(row => row.url));
	const baseScripts = scripts(baseline);
	const newScripts = scripts(candidate);
	const restoredScripts = restoration && scripts(restoration);
	const domains = new Set([...baseScripts].map(url => new URL(url).hostname));
	const rows = (capture: NetworkCapture) => {
		const result = new Map<string, (typeof capture.entries)[number][]>();
		for (const row of capture.entries) {
			const key = `${row.method} ${row.url}`;
			const group = result.get(key);
			if (group) group.push(row);
			else result.set(key, [row]);
		}
		return result;
	};
	const base = rows(baseline);
	const next = rows(candidate);
	const restored = restoration && rows(restoration);
	const changes = [];
	for (const key of new Set([...base.keys(), ...next.keys(), ...(restored?.keys() ?? [])])) {
		const summarize = (entries: (typeof baseline.entries)[number][] | undefined) => {
			const samples = (entries ?? []).map(({ status, failure, blockedReason, requestHeaders, responseHeaders }) => ({
				status,
				failure,
				blockedReason,
				requestHeaders,
				responseHeaders,
			}));
			return { count: samples.length, samples: samples.slice(0, 3) };
		};
		const before = summarize(base.get(key));
		const after = summarize(next.get(key));
		const restoredResult = restored && summarize(restored.get(key));
		const unchanged = JSON.stringify(before) === JSON.stringify(after);
		if (!unchanged || (restoredResult && JSON.stringify(before) !== JSON.stringify(restoredResult)))
			changes.push({ request: key, before, after, restoration: restoredResult });
	}
	const networkSummary = (capture: NetworkCapture) => ({
		cacheHits: capture.entries.filter(row => row.cache).length,
		networkFailures: capture.entries.filter(row => row.failure).length,
		documents: capture.entries
			.filter(row => row.type === "Document")
			.slice(0, limit)
			.map(({ status, duration, failure }) => ({
				status,
				durationMs: duration < 0 ? undefined : duration,
				failure,
			})),
	});
	const eventCounts = (capture: NetworkCapture) => {
		const counts: Record<string, number> = {};
		for (const event of capture.events) {
			const key = `${event.source} / ${event.code}`;
			counts[key] = (counts[key] ?? 0) + 1;
		}
		return counts;
	};
	const partial = captures.some(capture => capture.state !== "complete" || capture.omissions.size > 0);
	return {
		baseline: baseline.summary(),
		candidate: candidate.summary(),
		restoration: restoration?.summary(),
		conclusion: partial ? "inconclusive" : "browser-comparison",
		scripts: {
			added: [...newScripts].filter(url => !baseScripts.has(url)).slice(0, limit),
			removed: [...baseScripts].filter(url => !newScripts.has(url)).slice(0, limit),
			baselineDomains: [...domains].slice(0, limit).map(domain => {
				const seen = (set: Set<string>) => [...set].some(url => new URL(url).hostname === domain);
				return {
					domain,
					observedInCandidate: seen(newScripts),
					observedInRestoration: restoredScripts && seen(restoredScripts),
				};
			}),
		},
		requestChanges: changes.slice(0, limit),
		totalRequestChanges: changes.length,
		network: {
			baseline: networkSummary(baseline),
			candidate: networkSummary(candidate),
			restoration: restoration && networkSummary(restoration),
		},
		events: {
			baseline: eventCounts(baseline),
			candidate: eventCounts(candidate),
			restoration: restoration && eventCounts(restoration),
		},
	};
}
