import { describe, expect, it } from "bun:test";
import { imageDraftForInput } from "../src/modes/components/image-draft";
import {
	imageHash,
	resolveRetainedImageSource,
	submittedImageDisplaySources,
	submittedImageSourceRecords,
} from "../src/modes/components/image-source-records";

const source = {
	type: "image" as const,
	mimeType: "image/png",
	data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC",
};

describe("accepted image source references", () => {
	it("allocates distinct positions to identical images in a combined queued turn", async () => {
		const draft = await imageDraftForInput("inspect", [source, source]);
		const input = {
			text: "inspect",
			images: [source, source],
			draft,
			acceptedImageIndices: [2, 3],
			imageModels: Object.fromEntries(draft.attachments.map(attachment => [attachment.id, imageHash(source)])),
			cancelled: false,
			started: true,
		};
		expect(submittedImageSourceRecords(input).map(record => record.index)).toEqual([2, 3]);
		input.images = [source];
		expect(submittedImageSourceRecords(input)).toHaveLength(1);
	});
	it("chooses original optimistic display bytes without altering transport images", async () => {
		const model = {
			...source,
			data: await new Bun.Image(Buffer.from(source.data, "base64")).resize(20, 10).png().toBase64(),
		};
		const draft = await imageDraftForInput("inspect", [source]);
		const input = {
			text: "inspect",
			images: [model],
			draft,
			imageModels: { [draft.attachments[0].id]: imageHash(model) },
			cancelled: false,
			started: true,
		};
		expect(submittedImageDisplaySources(input)).toEqual([source]);
		expect(input.images).toEqual([model]);
		delete input.draft.sources[draft.attachments[0].source];
		expect(submittedImageDisplaySources(input)).toEqual([model]);
	});
	it("resolves verified retained source bytes using message and model identity", async () => {
		const model = {
			...source,
			data: await new Bun.Image(Buffer.from(source.data, "base64")).resize(20, 10).png().toBase64(),
		};
		const hash = imageHash(source);
		let storedBytes = Buffer.from(source.data, "base64");
		const manager = {
			getEntries: () => [
				{
					type: "custom",
					customType: "image-sources",
					data: {
						messageTimestamp: 5450,
						images: [
							{
								index: 0,
								label: "original",
								modelHash: imageHash(model),
								source: { ...source, data: `blob:sha256:${hash}` },
							},
						],
					},
				},
			],
			getBlobStore: () => ({ get: async () => storedBytes }),
			readImageSourceRecovery: async () => null,
		} as unknown as Parameters<typeof resolveRetainedImageSource>[0];
		const image = { ...model, key: "user:5450:0", label: "model" };
		expect((await resolveRetainedImageSource(manager, image)).data).toBe(source.data);
		expect(await resolveRetainedImageSource(manager, { ...image, key: "user:5451:0" })).toEqual({
			...image,
			key: "user:5451:0",
		});
		storedBytes = Buffer.from("damaged");
		await expect(resolveRetainedImageSource(manager, image)).rejects.toThrow("integrity mismatch");
	});
});
