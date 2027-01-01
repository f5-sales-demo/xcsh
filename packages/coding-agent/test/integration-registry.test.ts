import { afterEach, describe, expect, spyOn, test, vi } from "bun:test";
import {
	describeIntegrationSetupNextAction,
	reviewAndExecuteIntegrationSetup,
	runPluginCommand,
	selectSetupIntegration,
	shouldSkipIntegrationSetup,
} from "../src/cli/plugin-cli";
import { IntegrationRegistry } from "../src/integrations/registry";
import {
	createSetupStepRunner,
	describeInstallSetupOutcome,
	describeInteractiveInstallSetupNextAction,
	describeSetupPlan,
	executeInstallAuthorizedSetup,
	executeReviewedSetup,
} from "../src/integrations/setup";
import { personProfileService } from "../src/person-profile/service";

const ready = <T>(value: T) => ({ state: "ready" as const, value });

test("interactive install gives separate-setup plugins an exact slash-command next action", () => {
	expect(
		describeInteractiveInstallSetupNextAction("herdr", {
			setupRequired: true,
			setupAuthorization: "separate",
		}),
	).toBe("/plugins setup herdr");
	expect(
		describeInteractiveInstallSetupNextAction("herdr", {
			setupRequired: false,
			setupAuthorization: "separate",
		}),
	).toBeUndefined();
	expect(
		describeInteractiveInstallSetupNextAction("kvm", {
			setupRequired: true,
			setupAuthorization: "install",
		}),
	).toBeUndefined();
});

test("setup runner injects only declared active-context values", async () => {
	const run = createSetupStepRunner(
		name => ({ XCSH_API_URL: "https://tenant.example.test", XCSH_API_TOKEN: "secret" })[name],
	);
	const exitCode = await run({
		kind: "install",
		argv: [
			process.execPath,
			"-e",
			"process.exit(process.env.XCSH_API_URL && process.env.XCSH_API_TOKEN && !process.env.XCSH_UNDECLARED ? 0 : 1)",
		],
		timeoutMs: 1_000,
		environment: ["XCSH_API_URL", "XCSH_API_TOKEN"],
	});
	expect(exitCode).toBe(0);
});

test("setup runner can suppress non-interactive child output for an interactive loader", async () => {
	const spawn = vi.spyOn(Bun, "spawn").mockReturnValue({ exited: Promise.resolve(0) } as ReturnType<typeof Bun.spawn>);
	try {
		const run = createSetupStepRunner(() => undefined, { nonInteractiveOutput: "ignore" });
		await run({
			kind: "install",
			argv: ["controller", "setup", "apply"],
			timeoutMs: 1_000,
			stdin: "inherit",
		});

		const [argv, options] = spawn.mock.calls[0]!;
		expect(argv).toEqual(["controller", "setup", "apply"]);
		expect(options?.stdin).toBe("inherit");
		expect(options?.stdout).toBe("ignore");
		expect(options?.stderr).toBe("ignore");
	} finally {
		spawn.mockRestore();
	}
});

test("preserves an explicit native context-wizard setup action without an executable no-op plan", () => {
	const registry = new IntegrationRegistry();
	const handle = registry.register("plugin:platform", {
		id: "platform",
		name: "F5 Distributed Cloud Platform",
		plugin: "platform",
		kind: "local",
		setup: {
			pluginDependencies: [],
			requiredEnvironment: ["XCSH_API_URL", "XCSH_API_TOKEN", "XCSH_TENANT"],
			profileFields: [],
			steps: [],
			verification: [],
			guidedAction: { kind: "context_wizard" },
		},
		probe: async () => ({ state: "setup_required", reason: "not_authenticated" }),
	});

	expect(handle.setupPlan?.guidedAction).toEqual({ kind: "context_wizard" });
	expect(Object.isFrozen(handle.setupPlan?.guidedAction)).toBe(true);
	expect(describeSetupPlan(handle)).toContain("Guided action: native xcsh context wizard");
	expect(describeSetupPlan(handle)).not.toContain("Commands:\nVerification:");
});

test("rejects empty and mixed guided setup plans", () => {
	const register = (setup: unknown) =>
		new IntegrationRegistry().register("plugin:platform", {
			id: "platform",
			name: "F5 Distributed Cloud Platform",
			kind: "local",
			setup,
			probe: async () => ({ state: "setup_required" as const }),
		} as never);
	const base = { pluginDependencies: [], requiredEnvironment: [], profileFields: [], steps: [], verification: [] };

	expect(() => register(base)).toThrow("Invalid integration setup plan");
	expect(() =>
		register({
			...base,
			guidedAction: { kind: "context_wizard" },
			steps: [{ kind: "login", argv: ["never"], timeoutMs: 1_000 }],
		}),
	).toThrow("Invalid integration setup plan");
	expect(() => register({ ...base, guidedAction: { kind: "unknown" } })).toThrow("Invalid integration setup plan");
});

test("does not execute a guided setup plan as an empty command plan", async () => {
	const registry = new IntegrationRegistry();
	const handle = registry.register("plugin:platform", {
		id: "platform",
		name: "F5 Distributed Cloud Platform",
		kind: "local",
		setup: {
			pluginDependencies: [],
			requiredEnvironment: ["XCSH_API_URL", "XCSH_API_TOKEN", "XCSH_TENANT"],
			profileFields: [],
			steps: [],
			verification: [],
			guidedAction: { kind: "context_wizard" },
		},
		probe: async () => ({ state: "setup_required", reason: "not_authenticated" }),
	});

	await expect(executeReviewedSetup(handle, handle.setupPlan!)).rejects.toThrow("native interactive action");
});

describe("IntegrationRegistry", () => {
	let registry: IntegrationRegistry;
	afterEach(() => registry?.clear());

	test("rejects cross-owner collisions and permits owner-scoped unregister", () => {
		registry = new IntegrationRegistry();
		registry.register("plugin:a", { id: "github", name: "GitHub", kind: "network", probe: async () => ready(1) });
		expect(() =>
			registry.register("plugin:b", { id: "github", name: "Other", kind: "network", probe: async () => ready(2) }),
		).toThrow("already registered");
		expect(registry.unregister("plugin:b", "github")).toBe(false);
		expect(registry.unregister("plugin:a", "github")).toBe(true);
	});

	test("coalesces concurrent consumers and observes the network success TTL", async () => {
		let now = 1_000;
		let probes = 0;
		registry = new IntegrationRegistry({ now: () => now });
		const handle = registry.register("plugin:a", {
			id: "github",
			name: "GitHub",
			kind: "network",
			probe: async () => {
				probes++;
				await Bun.sleep(5);
				return ready(probes);
			},
		});
		const [a, b, c] = await Promise.all([handle.get(), handle.get(), handle.get()]);
		expect([a.value, b.value, c.value]).toEqual([1, 1, 1]);
		expect(probes).toBe(1);
		now += 29 * 60_000;
		expect((await handle.get()).value).toBe(1);
		now += 60_001;
		expect((await handle.get()).value).toBe(2);
	});

	test("uses five-minute local TTL and invalidation", async () => {
		let now = 1_000;
		let probes = 0;
		registry = new IntegrationRegistry({ now: () => now });
		const handle = registry.register("plugin:a", {
			id: "terraform",
			name: "Terraform",
			kind: "local",
			probe: async () => ready(++probes),
		});
		expect((await handle.get()).value).toBe(1);
		now += 299_999;
		expect((await handle.get()).value).toBe(1);
		handle.invalidate();
		expect((await handle.get()).value).toBe(2);
	});

	test("backs failures off exponentially without exposing exception values", async () => {
		let now = 1_000;
		let probes = 0;
		registry = new IntegrationRegistry({ now: () => now });
		const handle = registry.register("plugin:a", {
			id: "azure",
			name: "Azure",
			kind: "network",
			probe: async () => {
				probes++;
				throw new Error("secret tenant value");
			},
		});
		const first = await handle.get();
		expect(first).toMatchObject({ state: "error", reason: "invalid_response", retryAt: now + 300_000 });
		expect(JSON.stringify(first)).not.toContain("secret tenant value");
		now += 299_999;
		await handle.get();
		expect(probes).toBe(1);
		now += 2;
		const second = await handle.get();
		expect(second.retryAt).toBe(now + 600_000);
	});

	test("honors rate-limit retry and a one-hour minimum", async () => {
		let now = 1_000;
		let retryAfterMs = 10_000;
		registry = new IntegrationRegistry({ now: () => now });
		const handle = registry.register("plugin:a", {
			id: "gitlab",
			name: "GitLab",
			kind: "network",
			probe: async () => ({ state: "rate_limited", reason: "rate_limited", retryAfterMs }),
		});
		expect((await handle.get()).retryAt).toBe(now + 3_600_000);
		now += 3_600_001;
		retryAfterMs = 7_200_000;
		expect((await handle.get()).retryAt).toBe(now + 7_200_000);
	});

	test("validates dependencies and rejects cycles", () => {
		registry = new IntegrationRegistry();
		registry.register("plugin:a", {
			id: "platform",
			name: "Platform",
			kind: "local",
			dependencies: ["azure"],
			probe: async () => ready(undefined),
		});
		expect(() =>
			registry.register("plugin:b", {
				id: "azure",
				name: "Azure",
				kind: "network",
				dependencies: ["platform"],
				probe: async () => ready(undefined),
			}),
		).toThrow("dependency cycle");
	});

	test("freezes reviewed setup plans and performs exactly one post-setup verification", async () => {
		let probes = 0;
		registry = new IntegrationRegistry();
		const handle = registry.register("plugin:a", {
			id: "github",
			name: "GitHub",
			kind: "network",
			setup: {
				pluginDependencies: ["platform"],
				requiredEnvironment: ["GH_HOST"],
				profileFields: ["accounts", "email"],
				steps: [{ kind: "login", argv: ["gh", "auth", "login"], timeoutMs: 120_000 }],
				verification: [{ argv: ["gh", "auth", "status"], timeoutMs: 15_000 }],
			},
			probe: async () => ready(++probes),
		});
		const plan = handle.setupPlan!;
		expect(Object.isFrozen(plan)).toBe(true);
		expect(Object.isFrozen(plan.steps[0].argv)).toBe(true);
		await handle.get();
		expect(probes).toBe(1);
		await handle.verifyAfterSetup(plan);
		expect(probes).toBe(2);
		expect((await handle.get()).value).toBe(2);
		expect(probes).toBe(2);
		expect(() => handle.verifyAfterSetup(structuredClone(plan))).toThrow("reviewed setup plan");
	});

	test("accepts bounded two-hour infrastructure setup steps", () => {
		registry = new IntegrationRegistry();
		const handle = registry.register("plugin:kvm", {
			id: "kvm",
			name: "KVM",
			kind: "local",
			setup: {
				pluginDependencies: ["platform"],
				requiredEnvironment: ["XCSH_API_URL", "XCSH_API_TOKEN"],
				profileFields: [],
				steps: [{ kind: "install", argv: ["kvm-smsv2ctl", "setup", "apply"], timeoutMs: 7_200_000 }],
				verification: [{ argv: ["kvm-smsv2ctl", "setup", "status"], timeoutMs: 60_000 }],
			},
			probe: async () => ready(undefined),
		});

		expect(handle.setupPlan?.steps[0]?.timeoutMs).toBe(7_200_000);
	});

	test("owner cleanup removes all registrations", () => {
		registry = new IntegrationRegistry();
		registry.register("plugin:a", { id: "one", name: "One", kind: "local", probe: async () => ready(1) });
		registry.register("plugin:a", { id: "two", name: "Two", kind: "local", probe: async () => ready(2) });
		expect(registry.unregisterOwner("plugin:a")).toBe(2);
		expect(registry.list()).toEqual([]);
	});

	test("executes only the immutable reviewed argv and verifies once", async () => {
		let probes = 0;
		registry = new IntegrationRegistry();
		const handle = registry.register("plugin:a", {
			id: "github",
			name: "GitHub",
			plugin: "github@f5-sales-demo",
			kind: "network",
			setup: {
				pluginDependencies: [],
				requiredEnvironment: ["GH_HOST"],
				profileFields: ["accounts"],
				steps: [{ kind: "login", argv: ["gh", "auth", "login"], timeoutMs: 10_000 }],
				verification: [{ argv: ["gh", "auth", "status"], timeoutMs: 5_000 }],
			},
			probe: async () => ready(++probes),
		});
		const reviewed = handle.setupPlan!;
		const seen: string[][] = [];
		const result = await executeReviewedSetup(handle, reviewed, async step => {
			seen.push([...step.argv]);
			return 0;
		});
		expect(seen).toEqual([["gh", "auth", "login"]]);
		expect(result.value).toBe(1);
		expect(probes).toBe(1);
		expect(describeSetupPlan(handle)).toContain("gh auth login");
		expect(describeSetupPlan(handle)).toContain("GH_HOST");
	});

	test("selects the sole setup-bearing integration for a multi-integration plugin", () => {
		registry = new IntegrationRegistry();
		const account = registry.register("plugin:github", {
			id: "github",
			name: "GitHub",
			plugin: "github",
			kind: "network",
			setup: {
				pluginDependencies: [],
				requiredEnvironment: [],
				profileFields: ["accounts"],
				steps: [{ kind: "login", argv: ["gh", "auth", "login"], timeoutMs: 10_000 }],
				verification: [{ argv: ["gh", "api", "user"], timeoutMs: 5_000 }],
			},
			probe: async () => ready(undefined),
		});
		registry.register("plugin:github", {
			id: "github_email",
			name: "GitHub email",
			plugin: "github",
			kind: "network",
			probe: async () => ready(undefined),
		});
		expect(selectSetupIntegration(registry.list(), "github")).toBe(account);
	});

	test("accepts a fully qualified marketplace plugin id for setup", () => {
		registry = new IntegrationRegistry();
		const integration = registry.register("plugin:xorg", {
			id: "xorg",
			name: "Xorg desktop",
			plugin: "xorg",
			kind: "local",
			setup: {
				pluginDependencies: [],
				requiredEnvironment: [],
				profileFields: [],
				steps: [{ kind: "install", argv: ["xorgctl", "setup", "apply"], timeoutMs: 10_000 }],
				verification: [],
			},
			probe: async () => ready(undefined),
		});
		expect(selectSetupIntegration(registry.list(), "xorg@f5-sales-demo-marketplace")).toBe(integration);
	});

	test("does not execute setup or verification when the integration is already ready", async () => {
		const get = async () => ({
			id: "github",
			name: "GitHub",
			state: "ready" as const,
			checkedAt: 1,
			durationMs: 0,
		});
		const verifyAfterSetup = () => {
			throw new Error("setup must not run");
		};
		const result = await reviewAndExecuteIntegrationSetup({
			id: "github",
			name: "GitHub",
			setupPlan: {
				pluginDependencies: [],
				requiredEnvironment: [],
				profileFields: [],
				steps: [{ kind: "login", argv: ["never"], timeoutMs: 1_000 }],
				verification: [],
			},
			get,
			invalidate() {},
			verifyAfterSetup,
		});
		expect(result.state).toBe("ready");
	});

	test("reconciles Person collectors when explicit setup reuses existing credentials", async () => {
		registry = new IntegrationRegistry();
		const handle = registry.register("plugin:github", {
			id: "github",
			name: "GitHub",
			kind: "network",
			probe: async () => ready({}),
			setup: {
				pluginDependencies: [],
				requiredEnvironment: [],
				profileFields: ["accounts"],
				steps: [{ kind: "login", argv: ["never"], timeoutMs: 1_000 }],
				verification: [],
			},
		});
		const reconcile = spyOn(personProfileService, "reconcileFromCollectors").mockResolvedValue({
			schemaVersion: 2,
			state: "empty",
			revision: 0,
			facts: {},
			observations: [],
			provenance: {},
			suppressed: {},
			configuredSources: [],
		});
		try {
			expect((await reviewAndExecuteIntegrationSetup(handle)).state).toBe("ready");
			expect(reconcile).toHaveBeenCalledTimes(1);
		} finally {
			reconcile.mockRestore();
		}
	});

	test.each([false, true])("forced setup reconciles only declared person-profile fields (%s)", async usesProfile => {
		registry = new IntegrationRegistry();
		const handle = registry.register("plugin:fixture", {
			id: "fixture",
			name: "Fixture",
			kind: "local",
			probe: async () => ready({}),
			setup: {
				pluginDependencies: [],
				requiredEnvironment: [],
				profileFields: usesProfile ? ["accounts"] : [],
				steps: [],
				verification: [{ argv: ["/usr/bin/true"], timeoutMs: 1_000 }],
			},
		});
		const reconcile = spyOn(personProfileService, "reconcileFromCollectors").mockRejectedValue(
			new Error("person profile storage lock_busy"),
		);
		try {
			const setup = reviewAndExecuteIntegrationSetup(handle, { force: true });
			if (usesProfile) {
				await expect(setup).rejects.toThrow("person profile storage lock_busy");
				expect(reconcile).toHaveBeenCalledTimes(1);
			} else {
				expect((await setup).state).toBe("ready");
				expect(reconcile).not.toHaveBeenCalled();
			}
		} finally {
			reconcile.mockRestore();
		}
	});

	test("forced setup reruns a ready integration while ordinary setup remains a no-op", () => {
		expect(shouldSkipIntegrationSetup("ready", false)).toBe(true);
		expect(shouldSkipIntegrationSetup("ready", true)).toBe(false);
		expect(shouldSkipIntegrationSetup("setup_required", false)).toBe(false);
	});

	test("direct CLI setup directs guided actions to the interactive xcsh TUI", async () => {
		const plan = {
			pluginDependencies: [],
			requiredEnvironment: ["XCSH_API_URL", "XCSH_API_TOKEN", "XCSH_TENANT"],
			profileFields: [],
			steps: [],
			verification: [],
			guidedAction: { kind: "context_wizard" as const },
		};
		await expect(
			reviewAndExecuteIntegrationSetup({
				id: "platform",
				name: "F5 Distributed Cloud Platform",
				plugin: "platform",
				setupPlan: plan,
				get: async () => ({
					id: "platform",
					name: "F5 Distributed Cloud Platform",
					plugin: "platform",
					state: "setup_required" as const,
					checkedAt: 1,
					durationMs: 0,
				}),
				invalidate() {},
				verifyAfterSetup: vi.fn(),
			}),
		).rejects.toThrow("run /plugins setup platform in the xcsh TUI");
	});

	test("setup next actions distinguish native guided setup from executable CLI setup", () => {
		const base = {
			id: "platform",
			name: "F5 Distributed Cloud Platform",
			plugin: "platform",
			get: async () => ({
				id: "platform",
				name: "F5 Distributed Cloud Platform",
				state: "setup_required" as const,
				checkedAt: 1,
				durationMs: 0,
			}),
			invalidate() {},
			verifyAfterSetup: vi.fn(),
		};
		expect(
			describeIntegrationSetupNextAction({
				...base,
				setupPlan: {
					pluginDependencies: [],
					requiredEnvironment: [],
					profileFields: [],
					steps: [],
					verification: [],
					guidedAction: { kind: "context_wizard" },
				},
			}),
		).toBe("Open xcsh interactively and run /plugins setup platform");
		expect(
			describeIntegrationSetupNextAction({
				...base,
				setupPlan: {
					pluginDependencies: [],
					requiredEnvironment: [],
					profileFields: [],
					steps: [{ kind: "login", argv: ["example"], timeoutMs: 1_000 }],
					verification: [],
				},
			}),
		).toBe("xcsh plugin setup platform");
	});

	test("install authorization executes setup once without a second confirmation", async () => {
		let executions = 0;
		const plan = {
			pluginDependencies: [],
			requiredEnvironment: [],
			profileFields: [],
			steps: [{ kind: "install" as const, argv: ["controller", "setup", "apply"], timeoutMs: 1_000 }],
			verification: [],
		};
		const result = await executeInstallAuthorizedSetup({
			plugin: "kvm",
			lifecycle: { setupRequired: true, setupAuthorization: "install" },
			trigger: "direct-install",
			handles: [
				{
					id: "kvm_smsv2",
					name: "KVM SMSv2",
					plugin: "kvm@f5-sales-demo",
					setupPlan: plan,
					get: async () => ({
						id: "kvm_smsv2",
						name: "KVM SMSv2",
						state: "setup_required",
						checkedAt: 1,
						durationMs: 0,
					}),
					invalidate() {},
					verifyAfterSetup: async () => ({
						id: "kvm_smsv2",
						name: "KVM SMSv2",
						state: "ready",
						checkedAt: 2,
						durationMs: 0,
					}),
				},
			],
			run: async () => {
				executions++;
				return 0;
			},
		});
		expect(result?.state).toBe("ready");
		expect(executions).toBe(1);
	});

	test("install authorization leaves dependency-blocked setup pending without executing it", async () => {
		let executions = 0;
		const plan = {
			pluginDependencies: ["platform"],
			requiredEnvironment: ["XCSH_API_URL", "XCSH_API_TOKEN"],
			profileFields: [],
			steps: [{ kind: "install" as const, argv: ["kvm-smsv2ctl", "setup", "apply"], timeoutMs: 1_000 }],
			verification: [],
		};
		const blocked = {
			id: "kvm",
			name: "KVM SMSv2",
			state: "unavailable" as const,
			reason: "dependency_missing" as const,
			checkedAt: 1,
			durationMs: 0,
		};
		const result = await executeInstallAuthorizedSetup({
			plugin: "kvm",
			lifecycle: { setupRequired: true, setupAuthorization: "install" },
			trigger: "direct-install",
			handles: [
				{
					id: "kvm",
					name: "KVM SMSv2",
					plugin: "kvm",
					setupPlan: plan,
					get: async () => blocked,
					invalidate() {},
					verifyAfterSetup: async () => {
						throw new Error("dependency-blocked setup must not run verification");
					},
				},
			],
			run: async () => {
				executions++;
				return 0;
			},
		});
		expect(result).toEqual(blocked);
		expect(executions).toBe(0);
	});

	test("dependency-blocked install outcome names the blocking dependency and next action", () => {
		expect(
			describeInstallSetupOutcome(
				"kvm",
				{
					state: "unavailable",
					reason: "dependency_missing",
				},
				[{ pluginId: "platform@f5-sales-demo-marketplace" }, { pluginId: "kvm@f5-sales-demo-marketplace" }],
				[
					{
						id: "platform",
						plugin: "platform",
						setupPlan: {
							pluginDependencies: [],
							requiredEnvironment: [],
							profileFields: [],
							steps: [],
							verification: [],
							guidedAction: { kind: "context_wizard" },
						},
					},
				],
			),
		).toBe("kvm: unavailable (dependency_missing)\nnext: /plugins setup platform");
	});

	test.each(["bulk-install", "upgrade", "cache-refresh", "dependency-install"] as const)(
		"%s never consumes install-scoped setup authorization",
		async trigger => {
			let executions = 0;
			const result = await executeInstallAuthorizedSetup({
				plugin: "kvm",
				lifecycle: { setupRequired: true, setupAuthorization: "install" },
				trigger,
				handles: [],
				run: async () => {
					executions++;
					return 0;
				},
			});
			expect(result).toBeUndefined();
			expect(executions).toBe(0);
		},
	);
});

test("noninteractive force setup requires a terminal before resolving the plugin", async () => {
	const error = await runPluginCommand({ action: "setup", args: ["fixture"], flags: { force: true } }).catch(
		error => error,
	);
	expect(error.constructor.name).toBe("CliUsageError");
	expect(error.message).toBe("Plugin setup requires an interactive terminal");
});
