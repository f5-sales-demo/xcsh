import { expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { Settings } from "../src/config/settings";
import { ArtifactReader } from "../src/modes/components/artifact-reader";
import { initTheme } from "../src/modes/theme/theme";

test("keeps late Summaries in the scoped inventory tab that requested them", async () => {
	await Settings.init({ inMemory: true });
	await initTheme(false, "unicode");
	const owner = {};
	const pending = {
		app: Promise.withResolvers<string>(),
		shared: Promise.withResolvers<string>(),
	};
	const reader = new ArtifactReader({
		scope: () => ({ owner, id: "fixture", cwd: tmpdir() }),
		resourceScope: () => "bound-context",
		supportsResource: () => true,
		readArtifact: async () => undefined,
		readResource: async target => ({
			markdown: `## ${target.namespace}/${target.name}\n\nVerified configuration`,
			analyze: () => pending[target.namespace === "app" ? "app" : "shared"].promise,
		}),
		openWeb: () => {},
		openDesktop: () => {},
		showImages: () => false,
		focus: focused => {
			reader.focused = focused;
		},
		copyOnRelease: false,
		copy: async () => ({ ok: false, error: "fixture" }),
		requestRender: () => {},
	});
	const target = {
		kind: "resource",
		name: "same-name",
		resourceType: "app_settings",
		namespace: "app",
		context: "bound-context",
		tenant: "demo-tenant",
		resourceLabel: "App Settings",
		report: "app-report",
		row: 0,
	} as const;
	const frame = () => Bun.stripANSI(reader.render(reader.width(180), 20).join("\n"));
	try {
		reader.openResource(target);
		await Bun.sleep(0);
		expect(frame()).toContain("app/same-name");
		expect(frame()).toContain("Generating summary");
		reader.openResource({ ...target, namespace: "shared", report: "shared-report" });
		await Bun.sleep(0);
		pending.shared.resolve("Shared namespace finding");
		await Bun.sleep(0);
		expect(frame()).toContain("shared/same-name");
		expect(frame()).toContain("Shared namespace finding");
		pending.app.resolve("Application namespace finding");
		await Bun.sleep(0);
		expect(frame()).toContain("Shared namespace finding");
		expect(frame()).not.toContain("Application namespace finding");
		reader.openResource(target);
		expect(frame()).toContain("app/same-name");
		expect(frame()).toContain("Application namespace finding");
	} finally {
		reader.reset();
	}
});
