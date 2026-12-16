import { describe, expect, it } from "bun:test";
import {
	type ContextOverrides,
	isContextId,
	isInlineContext,
	isPointerContext,
	mergePointerOverrides,
	normalizeApiUrl,
	validateLocalContextFile,
	type XCSHContextData,
} from "../src/xcsh-context-resolver";

const id = "74021443-8d5f-4eff-b953-239778fee9fa";
const profileId = "58da4fca-68a6-4bf2-a2fb-447ca3cd5cb8";

describe("isPointerContext", () => {
	it("returns true when 'profileId' field is present and no 'apiUrl'", () => {
		const data = { id, profileId, overrides: { defaultNamespace: "ns" } };
		expect(isPointerContext(data)).toBe(true);
	});

	it("returns false when 'apiUrl' is present", () => {
		const data = { apiUrl: "https://example.com", apiToken: "tok" };
		expect(isPointerContext(data)).toBe(false);
	});

	it("returns false for null/undefined", () => {
		expect(isPointerContext(null)).toBe(false);
		expect(isPointerContext(undefined)).toBe(false);
	});
});

describe("isInlineContext", () => {
	it("returns true when 'apiUrl' is present", () => {
		const data = { name: "test", apiUrl: "https://x.com", apiToken: "t", defaultNamespace: "ns" };
		expect(isInlineContext(data)).toBe(true);
	});

	it("returns false when only 'profileId' field is present", () => {
		const data = { id, profileId };
		expect(isInlineContext(data)).toBe(false);
	});
});

describe("validateLocalContextFile", () => {
	it("accepts a valid pointer context", () => {
		const data = { id, profileId };
		expect(validateLocalContextFile(data)).toEqual({ valid: true });
	});

	it("accepts a valid inline context", () => {
		const data = { name: "x", apiUrl: "https://x.com", apiToken: "t", defaultNamespace: "ns" };
		expect(validateLocalContextFile(data)).toEqual({ valid: true });
	});

	it("rejects when both 'profileId' and 'apiUrl' are present", () => {
		const data = { id, profileId, apiUrl: "https://x.com" };
		const result = validateLocalContextFile(data);
		expect(result.valid).toBe(false);
		expect(result.error).toContain("both");
	});

	it("rejects when neither 'profileId' nor 'apiUrl' is present", () => {
		const data = { name: "orphan" };
		const result = validateLocalContextFile(data);
		expect(result.valid).toBe(false);
	});
});

describe("mergePointerOverrides", () => {
	const base: XCSHContextData = {
		name: "prod",
		apiUrl: "https://prod.example.com",
		apiToken: "token123",
		defaultNamespace: "system",
		env: { EXISTING: "value" },
	};

	it("overrides defaultNamespace", () => {
		const overrides: ContextOverrides = { defaultNamespace: "my-ns" };
		const merged = mergePointerOverrides(base, overrides);
		expect(merged.defaultNamespace).toBe("my-ns");
		expect(merged.apiUrl).toBe(base.apiUrl);
		expect(merged.apiToken).toBe(base.apiToken);
	});

	it("merges env vars (does not replace)", () => {
		const overrides: ContextOverrides = { env: { NEW_VAR: "new" } };
		const merged = mergePointerOverrides(base, overrides);
		expect(merged.env).toEqual({ EXISTING: "value", NEW_VAR: "new" });
	});

	it("override env wins on conflict", () => {
		const overrides: ContextOverrides = { env: { EXISTING: "overridden" } };
		const merged = mergePointerOverrides(base, overrides);
		expect(merged.env?.EXISTING).toBe("overridden");
	});

	it("returns base unchanged when overrides is empty", () => {
		const merged = mergePointerOverrides(base, {});
		expect(merged).toEqual(base);
	});
});

describe("isContextId", () => {
	it("accepts UUIDv4 and rejects arbitrary names or path traversal", () => {
		expect(isContextId(id)).toBe(true);
		for (const candidate of ["prod", "list", "", "../escape", id.toUpperCase()]) {
			expect(isContextId(candidate)).toBe(false);
		}
	});
});

describe("normalizeApiUrl", () => {
	it("reduces a URL to its origin", () => {
		expect(normalizeApiUrl("https://x.example.com/")).toBe("https://x.example.com");
		expect(normalizeApiUrl("https://x.example.com///")).toBe("https://x.example.com");
		expect(normalizeApiUrl("https://x.example.com/api")).toBe("https://x.example.com");
		expect(normalizeApiUrl("https://x.example.com/web/home?iss=tok#frag")).toBe("https://x.example.com");
	});

	it("leaves a bare origin unchanged and preserves an explicit port", () => {
		expect(normalizeApiUrl("https://x.example.com")).toBe("https://x.example.com");
		expect(normalizeApiUrl("https://x.example.com:8443/path")).toBe("https://x.example.com:8443");
	});

	it("falls back to trailing-slash strip for an unparseable value", () => {
		expect(normalizeApiUrl("not a url/")).toBe("not a url");
	});
});
