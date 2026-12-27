import { expect, test } from "bun:test";
import type { InteractiveModeContext } from "../src/modes/types";
import { consoleInventoryRoutes } from "../src/services/console-inventory";
import { handleInventoryCommand } from "../src/slash-commands/inventory";
import {
	completeInventoryArguments,
	type InventoryNavigationNode,
	inventoryNavigation,
} from "../src/slash-commands/inventory-navigation";

function destinations(nodes: readonly InventoryNavigationNode[], parents: string[] = []): [string, string][] {
	return nodes.flatMap(node => {
		const path = [...parents, node.segment];
		return [
			...(node.routeId ? [[path.join(" "), node.routeId] as [string, string]] : []),
			...destinations(node.children ?? [], path),
		];
	});
}

test("projects a unique selectable path for every list destination", () => {
	const paths = destinations(inventoryNavigation);
	expect(paths.map(([, id]) => id).sort()).toEqual(
		consoleInventoryRoutes()
			.map(route => route.id)
			.sort(),
	);
	expect(new Set(paths.map(([path]) => path)).size).toBe(325);
	for (const [path] of paths) expect(path).not.toMatch(/(?:^| )(?:manage|overview) /);
	const discovery = "route-4d7c1ba98ae5ef4bd40c";
	for (const [path, id] of [
		["waap load-balancers origin-pools", "route-613568e5e4d23be4fe4b"],
		["waap load-balancers http-load-balancers", "route-a9980bb736bdaeb530b6"],
		["waap load-balancers http-load-balancers-default", "route-74c23adba7c106c45fe9"],
		["waap api-security api-discovery-policies", discovery],
		["waap shared-objects waf-exclusion-policy", "route-46eb01a51575cb74b11a"],
	])
		expect(paths).toContainEqual([path, id]);
});

test("completes one level, reports reader coverage, and suggests namespace arguments", () => {
	const origin = "waap load-balancers origin-pools";
	const unavailable = "waap service-policies active-service-policies";
	expect(completeInventoryArguments("")).toContainEqual(
		expect.objectContaining({ label: "Web App & API Protection", value: "waap " }),
	);
	expect(completeInventoryArguments("waap l")).toContainEqual(
		expect.objectContaining({ label: "Load Balancers", value: "waap load-balancers " }),
	);
	expect(completeInventoryArguments("waap load-balancers ori")).toEqual([
		expect.objectContaining({ label: "Origin Pools", value: origin }),
	]);
	for (const mode of ["direct", "managed_support"] as const) {
		expect(completeInventoryArguments("waap service-policies active", { mode })).toContainEqual(
			expect.objectContaining({
				label: "Active Service Policies",
				value: unavailable,
				description: "Rows unavailable",
			}),
		);
	}
	expect(completeInventoryArguments(`${origin} `)?.map(item => item.value)).toEqual([
		`${origin} --namespace `,
		`${origin} --all-namespaces`,
		`${origin} --name `,
		`${origin} --filter `,
		`${origin} --for-load-balancer `,
		`${origin} --show-load-balancers `,
	]);
	expect(completeInventoryArguments(`${origin} --namespace de`, { namespace: "demo" })).toContainEqual(
		expect.objectContaining({ value: `${origin} --namespace demo` }),
	);
});

function commandContext(choices: Array<RegExp | undefined> = []) {
	const queries: unknown[] = [];
	const warnings: string[] = [];
	const titles: string[] = [];
	const ctx = {
		session: {
			isStreaming: false,
			contextService: { getStatus: () => ({ activeContextNamespace: "demo" }) },
			showInventory: (query: unknown) => queries.push(query),
		},
		showWarning: (message: string) => warnings.push(message),
		showHookSelector: async (title: string, options: string[]) => {
			titles.push(title);
			const choice = choices.shift();
			if (!choice) return undefined;
			const option = options.find(label => choice.test(label));
			expect(option).toBeDefined();
			return option;
		},
	} as unknown as InteractiveModeContext;
	return { ctx, queries, warnings, titles };
}

test("browses by workspace, supports Back, and only dispatches a destination", async () => {
	const { ctx, queries, titles } = commandContext([
		/^Web App & API Protection/,
		/^Shared Objects/,
		/Back/,
		/^API Security/,
		/^API Discovery Policies/,
	]);
	await handleInventoryCommand("", ctx);
	expect(titles).toHaveLength(5);
	expect(queries).toEqual([
		expect.objectContaining({ routeId: "route-4d7c1ba98ae5ef4bd40c", namespaceScope: "selected" }),
	]);
	const cancelled = commandContext([/^Load Balancers/]);
	await handleInventoryCommand("waap", cancelled.ctx);
	expect(cancelled.titles).toHaveLength(2);
	expect(cancelled.queries).toEqual([]);
});

test("dispatches typed paths with the requested scope and rejects invalid arguments before dispatch", async () => {
	const { ctx, queries, warnings } = commandContext();
	const base = "waap load-balancers origin-pools";
	await handleInventoryCommand(base, ctx);
	await handleInventoryCommand(`${base} --namespace example-other`, ctx);
	await handleInventoryCommand(`${base} --all-namespaces`, ctx);
	await handleInventoryCommand("example-other", ctx);
	await handleInventoryCommand("waap load-balancers http-load-balancers-default", ctx);
	for (const args of [
		`${base} --namespace`,
		`${base} --namespace ../system`,
		`${base} --all-namespaces --namespace demo`,
		"waap invalid menu",
		"waap --all-namespaces",
		"waap load-balancers http-load-balancers-default --all-namespaces",
	])
		await handleInventoryCommand(args, ctx);
	expect(warnings).toHaveLength(6);
	expect(queries).toEqual([
		expect.objectContaining({ routeId: "route-613568e5e4d23be4fe4b", namespaceScope: "selected" }),
		expect.objectContaining({ namespace: "example-other", namespaceScope: "explicit" }),
		expect.objectContaining({ namespaceScope: "all" }),
		expect.objectContaining({ namespace: "example-other", namespaceScope: "explicit" }),
		expect.objectContaining({ routeId: "route-74c23adba7c106c45fe9" }),
	]);
});

test("destinations with children can be browsed or read directly", async () => {
	const base = "waap bot-defense-management bot-risk-policies";
	expect(completeInventoryArguments(`${base} `)).toContainEqual(
		expect.objectContaining({ value: `${base} endpoint-policy` }),
	);
	const { ctx, queries } = commandContext([
		/^Bot Defense Management/,
		/^Bot & Risk Policies/,
		/^List Bot & Risk Policies/,
	]);
	await handleInventoryCommand("waap", ctx);
	await handleInventoryCommand(base, ctx);
	expect(queries).toHaveLength(2);
	expect(queries[0]).toEqual(queries[1]);
});
