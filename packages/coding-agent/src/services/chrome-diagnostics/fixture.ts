export const fixtureScenarios = {
	"request-header": "The variant sends the fixed x-xcsh-diagnostic request marker and renders a fixed DOM marker.",
	"response-cache": "The variant makes the fixed widget response cacheable for 60 seconds.",
	widget: "The variant loads a second script version and renders the same dummy checkout.",
	"cold-cache": "The variant disables browser cache while both profiles reload the cacheable widget.",
	"slow-network": "The variant applies a fixed 300 ms network latency and limited throughput.",
	offline: "The variant takes the fresh browser offline before loading the dummy checkout.",
} as const;

export type FixtureScenario = keyof typeof fixtureScenarios;

export function startFixture(scenario: FixtureScenario) {
	let variant = false;
	let markerObserved = false;
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch(request) {
			const path = new URL(request.url).pathname;
			if (path === "/favicon.ico") return new Response(null, { status: 204 });
			if (path === "/") {
				if (variant && request.headers.get("x-xcsh-diagnostic") === "variant") markerObserved = true;
				const domMarker =
					scenario === "request-header" && variant ? '<p id="deployment-marker">Fixture candidate</p>' : "";
				const script = scenario === "widget" && variant ? "/widget-v2.js" : "/widget-v1.js";
				return new Response(
					'<!doctype html><title>Demo checkout</title><main><h1>Demo checkout</h1><p id="status"></p>' +
						domMarker +
						'</main><script src="' +
						script +
						'"></script>',
					{
						headers: {
							"Content-Type": "text/html; charset=utf-8",
							"Cache-Control": "no-store",
							"Content-Security-Policy":
								"default-src 'none'; script-src 'self'; base-uri 'none'; form-action 'none'",
						},
					},
				);
			}
			if (path === "/widget-v1.js" || path === "/widget-v2.js") {
				const cache = scenario === "cold-cache" || (scenario === "response-cache" && variant);
				const message =
					path === "/widget-v2.js" ? 'console.info("widget version two");' : 'console.log("widget version one");';
				return new Response(`document.getElementById("status").textContent = "Demo order ready";${message}`, {
					headers: {
						"Content-Type": "text/javascript",
						"Cache-Control": cache ? "public, max-age=60" : "no-store",
					},
				});
			}
			return new Response(null, { status: 404 });
		},
	});
	return {
		origin: server.url.origin,
		useVariant() {
			variant = true;
		},
		markerObserved() {
			return markerObserved;
		},
		stop: () => server.stop(true),
	};
}
