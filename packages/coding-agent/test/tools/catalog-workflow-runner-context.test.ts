import { describe, expect, it, spyOn } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BrowserProvider } from "../../src/browser/provider";
import { CONSOLE_CATALOG_DATA } from "../../src/internal-urls/console-catalog.generated";
import {
	captureContextExecution,
	runWithContextExecution,
	setContextExecutionDelegatedTenant,
} from "../../src/services/context-execution";
import type { ToolSession } from "../../src/tools";
import { CatalogWorkflowRunnerTool } from "../../src/tools/catalog-workflow-runner";

const catalogIsEmpty = Object.keys(CONSOLE_CATALOG_DATA.workflows).length === 0;

describe.skipIf(catalogIsEmpty)("runner context-driven base_url/namespace", () => {
	const tool = new CatalogWorkflowRunnerTool({ settings: { get: () => undefined } } as never);

	it("errors clearly when no base_url, no env, and no active context", async () => {
		const prev = process.env.XCSH_API_URL;
		process.env.XCSH_API_URL = "";
		try {
			await expect(
				tool.execute("t", {
					resource: "health-check",
					operation: "create",
					params: { name: "x", namespace: "demo" },
				} as never),
			).rejects.toThrow(/base_url|active tenant context|XCSH_API_URL/i);
		} finally {
			if (prev !== undefined) process.env.XCSH_API_URL = prev;
			else delete process.env.XCSH_API_URL;
		}
	});
});

describe("Console recreation preflight", () => {
	const origin = "https://tenant.example.invalid";
	const item = `${origin}/api/config/namespaces/demo/http_loadbalancers/test-object`;

	function inertBrowser(events: string[], onAcquire?: () => void): BrowserProvider {
		const unsupported = async (): Promise<never> => {
			throw new Error("Unexpected fixture browser request.");
		};
		return {
			name: "fixture",
			status: unsupported,
			async acquire() {
				events.push("acquire");
				onAcquire?.();
				return {
					mode: "fixture",
					page: {
						async goto() {
							events.push("navigate");
						},
						click: unsupported,
						fill: unsupported,
						selectOption: unsupported,
						scrollIntoView: unsupported,
						pressKey: unsupported,
						assertText: unsupported,
						waitFor: unsupported,
						screenshot: unsupported,
					},
					async release() {
						events.push("release");
					},
				};
			},
		};
	}

	async function fixture(
		response: () => Response,
		check: (input: {
			tool: CatalogWorkflowRunnerTool;
			params: Parameters<CatalogWorkflowRunnerTool["execute"]>[1];
			settings: ToolSession["settings"];
			requests: string[];
			browser: string[];
		}) => Promise<void>,
	) {
		const scratch = mkdtempSync(join(tmpdir(), "xcsh-recreation-test-"));
		const requests: string[] = [];
		const browser: string[] = [];
		const fetchMock = spyOn(globalThis, "fetch").mockImplementation(
			Object.assign(
				(...[input, init]: Parameters<typeof fetch>) => {
					const method = init?.method ?? "GET";
					requests.push(`${method} ${String(input)}`);
					if (method !== "GET") return Promise.reject(new Error("The fixture only accepts reads."));
					return Promise.resolve(response());
				},
				{ preconnect: fetch.preconnect },
			),
		);
		try {
			const dir = join(scratch, "catalog/workflows/http-load-balancer");
			mkdirSync(dir, { recursive: true });
			const workflow = (operation: string) =>
				JSON.stringify({
					schema: "urn:xcsh:console:workflow:v1",
					resource: "http-load-balancer",
					operation,
					name: "Test workflow",
					steps: [{ id: "navigate", action: "navigate", url: "/test-view" }],
				});
			writeFileSync(join(dir, "create.yaml"), workflow("create"));
			writeFileSync(join(dir, "view.yaml"), workflow("view"));
			const settings = {
				get: (key: string) =>
					({
						"xcsh.loginAuthority": "profile",
						"bash.environment": {
							XCSH_LOGIN_PROFILE: "fixture-profile",
							XCSH_API_URL: origin,
							XCSH_API_TOKEN: "fixture-token",
							XCSH_NAMESPACE: "demo",
						},
					})[key as "xcsh.loginAuthority" | "bash.environment"],
			} as ToolSession["settings"];
			const tool = new CatalogWorkflowRunnerTool({ settings } as ToolSession);
			tool.setProvider(inertBrowser(browser));
			await runWithContextExecution(captureContextExecution(settings), () =>
				check({
					tool,
					params: {
						catalog_path: scratch,
						base_url: origin,
						resource: "http-load-balancer",
						operation: "create",
						idempotency: "recreate",
						params: { name: "test-object", namespace: "demo" },
					},
					settings,
					requests,
					browser,
				}),
			);
		} finally {
			fetchMock.mockRestore();
			rmSync(scratch, { recursive: true, force: true });
		}
	}

	it("requires the exact named resource review before opening a browser", async () => {
		await fixture(
			() => Response.json({ metadata: { namespace: "demo", name: "test-object" } }),
			async ({ tool, params, requests, browser }) => {
				await expect(tool.execute("test", params)).rejects.toThrow(/reviewed.*\/delete/i);
				expect(requests).toEqual([`GET ${item}`]);
				expect(browser).toEqual([]);
			},
		);
	});

	it("opens the browser after a fresh exact absence check", async () => {
		await fixture(
			() => new Response(null, { status: 404 }),
			async ({ tool, params, requests, browser }) => {
				const result = await tool.execute("test", params);
				expect(result.details?.status).toBe("pass");
				expect(result.details?.steps.map(step => step.stepId)).toEqual(["pre-create-check", "navigate"]);
				expect(requests).toEqual([`GET ${item}`]);
				expect(browser).toEqual(["acquire", "navigate", "release"]);
			},
		);
	});

	it.each([302, 403, 503])("stops on an inconclusive HTTP %i read", async status => {
		await fixture(
			() => new Response(null, { status }),
			async ({ tool, params, requests, browser }) => {
				await expect(tool.execute("test", params)).rejects.toThrow(/could not verify.*absence/i);
				expect(requests).toEqual([`GET ${item}`]);
				expect(browser).toEqual([]);
			},
		);
	});

	it("requires the workflow namespace to match the selected namespace", async () => {
		await fixture(
			() => new Response(null, { status: 404 }),
			async ({ tool, params, requests, browser }) => {
				params.params!.namespace = "another";
				await expect(tool.execute("test", params)).rejects.toThrow(/selected namespace/i);
				expect(requests).toEqual([]);
				expect(browser).toEqual([]);
			},
		);
	});

	it("rejects a different origin before accessing the API or browser", async () => {
		await fixture(
			() => new Response(null, { status: 404 }),
			async ({ tool, params, requests, browser }) => {
				params.base_url = "https://other.example.invalid";
				await expect(tool.execute("test", params)).rejects.toThrow(/active F5 XC origin/i);
				expect(requests).toEqual([]);
				expect(browser).toEqual([]);
			},
		);
	});

	it("treats a conflicting named read as inconclusive", async () => {
		await fixture(
			() => Response.json({ metadata: { namespace: "another", name: "test-object" } }),
			async ({ tool, params, requests, browser }) => {
				await expect(tool.execute("test", params)).rejects.toThrow(/could not verify.*absence/i);
				expect(requests).toEqual([`GET ${item}`]);
				expect(browser).toEqual([]);
			},
		);
	});

	it("stops on activation changes during the exact read", async () => {
		let changeScope: () => void;
		await fixture(
			() => {
				changeScope();
				return new Response(null, { status: 404 });
			},
			async ({ tool, params, settings, requests, browser }) => {
				changeScope = () => setContextExecutionDelegatedTenant(settings, origin);
				await expect(tool.execute("test", params)).rejects.toThrow(/scope changed|aborted/i);
				expect(requests).toEqual([`GET ${item}`]);
				expect(browser).toEqual([]);
			},
		);
	});

	it("releases an acquired browser if the scope changed while attaching", async () => {
		await fixture(
			() => new Response(null, { status: 404 }),
			async ({ tool, params, settings, requests, browser }) => {
				tool.setProvider(inertBrowser(browser, () => setContextExecutionDelegatedTenant(settings, origin)));
				await expect(tool.execute("test", params)).rejects.toThrow(/scope changed/i);
				expect(requests).toEqual([`GET ${item}`]);
				expect(browser).toEqual(["acquire", "release"]);
			},
		);
	});

	it("blocks an already interrupted recreation before any effects", async () => {
		await fixture(
			() => new Response(null, { status: 404 }),
			async ({ tool, params, requests, browser }) => {
				await expect(tool.execute("test", params, AbortSignal.abort())).rejects.toThrow(/abort/i);
				expect(requests).toEqual([]);
				expect(browser).toEqual([]);
			},
		);
	});

	it("preserves read-only workflows", async () => {
		await fixture(
			() => new Response(null, { status: 404 }),
			async ({ tool, params, requests, browser }) => {
				await tool.execute("test", { ...params, operation: "view" });
				expect(requests).toEqual([]);
				expect(browser).toEqual(["acquire", "navigate", "release"]);
			},
		);
	});
});
