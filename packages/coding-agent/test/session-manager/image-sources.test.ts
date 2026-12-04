import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { TempDir } from "@f5-sales-demo/pi-utils";
import { BlobStore } from "../../src/session/blob-store";
import { SessionManager } from "../../src/session/session-manager";

const source = {
	type: "image" as const,
	mimeType: "image/png",
	data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC",
};
const hash = new Bun.CryptoHasher("sha256").update(Buffer.from(source.data, "base64")).digest("hex");
const records = [
	{
		id: "attachment",
		label: "Image 1",
		index: 0,
		modelHash: "model",
		source: { ...source, data: `blob:sha256:${hash}` },
	},
];

describe("accepted image source persistence", () => {
	let directory: TempDir;
	let manager: SessionManager;
	let store: BlobStore;
	beforeEach(() => {
		directory = TempDir.createSync("xcsh-image-sources-");
		manager = SessionManager.create(directory.path(), directory.path());
		store = new BlobStore(path.join(directory.path(), "blobs"));
		vi.spyOn(manager.getBlobStore(), "put").mockImplementation(bytes => store.put(bytes));
	});
	afterEach(async () => {
		await manager.close();
		vi.restoreAllMocks();
		await directory.remove();
	});
	it("preserves original source references and their message positions across replay", async () => {
		manager.appendMessage({ role: "user", content: "fixture", timestamp: 10 });
		await manager.recordImageSources(records, { [hash]: source }, { messageTimestamp: 10 });
		const sessionFile = manager.getSessionFile()!;
		await manager.close();
		manager = await SessionManager.open(sessionFile);
		const entry = manager.getEntries().find(entry => entry.type === "custom" && entry.customType === "image-sources");
		expect(entry?.type === "custom" && entry.data).toEqual({ images: records, messageTimestamp: 10 });
		expect((await store.get(hash))?.toString("base64")).toBe(source.data);
	});
	it("retains failed writes privately, retries them and releases recovery copies", async () => {
		const failed = vi.spyOn(manager.getBlobStore(), "put").mockRejectedValue(new Error("fixture storage failure"));
		await expect(manager.recordImageSources(records, { [hash]: source }, { messageTimestamp: 10 })).rejects.toThrow();
		const recovery = path.join(manager.getArtifactsDir()!, "pending-image-sources.json");
		expect((await fs.stat(recovery)).mode & 0o777).toBe(0o600);
		expect(await manager.readImageSourceRecovery(hash)).toEqual(source);
		failed.mockImplementation(bytes => store.put(bytes));
		expect(await manager.readImageSourceRecovery(hash)).toEqual(source);
		expect(await Bun.file(recovery).exists()).toBe(false);
		expect((await fs.readdir(manager.getArtifactsDir()!)).some(name => name.endsWith(".tmp"))).toBe(false);
	});
	it("keeps nonpersistent sources in memory without writing global blobs", async () => {
		await manager.close();
		manager = SessionManager.inMemory(directory.path());
		const put = vi.spyOn(manager.getBlobStore(), "put");
		await manager.recordImageSources(records, { [hash]: source }, { messageTimestamp: 10 });
		expect(put).not.toHaveBeenCalled();
		const entry = manager.getEntries().find(entry => entry.type === "custom" && entry.customType === "image-sources");
		expect(entry?.type === "custom" && entry.data).toEqual({
			images: [{ ...records[0], source }],
			messageTimestamp: 10,
		});
	});
});
