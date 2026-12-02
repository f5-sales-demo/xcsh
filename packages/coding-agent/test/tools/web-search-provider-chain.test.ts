import { afterEach, describe, expect, it, vi } from "bun:test";
import { getSearchProvider, resolveProviderChain } from "../../src/web/search/provider";

afterEach(() => vi.restoreAllMocks());
describe("session-selected provider resolution", () => {
	it("returns only the explicitly selected adapter", async () => {
		vi.spyOn(getSearchProvider("brave"), "isAvailable").mockReturnValue(true);
		const unrelated = vi.spyOn(getSearchProvider("anthropic"), "isAvailable");
		expect((await resolveProviderChain("brave")).map(provider => provider.id)).toEqual(["brave"]);
		expect(unrelated).not.toHaveBeenCalled();
	});
	it("rejects unavailable explicit adapters without falling through", async () => {
		vi.spyOn(getSearchProvider("exa"), "isAvailable").mockReturnValue(false);
		await expect(resolveProviderChain("exa")).rejects.toThrow("not configured");
	});
	it("preserves selected adapter availability failures", async () => {
		vi.spyOn(getSearchProvider("brave"), "isAvailable").mockImplementation(() =>
			Promise.reject(new Error("selected adapter failed")),
		);
		await expect(resolveProviderChain("brave")).rejects.toThrow("selected adapter failed");
	});
	it("requires session context for automatic selection", async () => {
		await expect(resolveProviderChain()).rejects.toThrow("active model");
	});
});
