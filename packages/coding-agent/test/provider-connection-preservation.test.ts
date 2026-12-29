import { expect, test, vi } from "bun:test";
import { runProviderConnectionFlow } from "../src/routing/provider-connection-flow";

for (const count of [0, 1, 6])
	test(`connection with ${count} discovered models does not require a model choice`, async () => {
		const commit = vi.fn(async () => {});
		const result = await runProviderConnectionFlow({
			collectCredentials: async () => ({ baseUrl: "https://gateway.example.test", apiKey: "synthetic" }),
			probe: async () => Array.from({ length: count }, (_, index) => `fixture/model-${index}`),
			commit,
			recover: async () => "cancel",
		});
		expect(result.status).toBe("completed");
		expect(commit).toHaveBeenCalledTimes(1);
	});
test("discovery failure retains submitted connection and exposes the failure for retry", async () => {
	const commit = vi.fn(async () => {});
	const result = await runProviderConnectionFlow({
		collectCredentials: async () => ({ baseUrl: "https://gateway.example.test", apiKey: "synthetic" }),
		probe: async () => {
			throw new Error("unreachable");
		},
		commit,
		recover: async () => "cancel",
	});
	expect(result).toEqual({ status: "completed", discoveryError: "unreachable" });
	expect(commit).toHaveBeenCalledTimes(1);
});
test("connection review cancellation prevents persistence", async () => {
	const commit = vi.fn(async () => {});
	const review = vi.fn(async () => false);
	const result = await runProviderConnectionFlow({
		collectCredentials: async () => ({ baseUrl: "https://gateway.example.test", apiKey: "synthetic" }),
		probe: async () => ["fixture/model"],
		review,
		commit,
		recover: async () => "retry",
	});
	expect(result).toEqual({ status: "cancelled" });
	expect(review).toHaveBeenCalledWith({
		credentials: { baseUrl: "https://gateway.example.test", apiKey: "synthetic" },
		probe: ["fixture/model"],
	});
	expect(commit).not.toHaveBeenCalled();
});

test("a failed connection commit is reviewed again before retry", async () => {
	const review = vi.fn(async () => true);
	const commit = vi.fn(async () => {}).mockRejectedValueOnce(new Error("synthetic write failure"));
	const probe = vi.fn(async () => ["fixture/model"]);
	const result = await runProviderConnectionFlow({
		collectCredentials: async () => ({ baseUrl: "https://gateway.example.test", apiKey: "synthetic" }),
		probe,
		review,
		commit,
		recover: async () => "retry",
	});
	expect(result).toEqual({ status: "completed", discoveryError: undefined });
	expect(probe).toHaveBeenCalledTimes(2);
	expect(review).toHaveBeenCalledTimes(2);
	expect(commit).toHaveBeenCalledTimes(2);
});
