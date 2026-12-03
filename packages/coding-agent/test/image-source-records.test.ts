import { describe, expect, it } from "bun:test";
import { imageDraftForInput } from "../src/modes/components/image-draft";
import { imageHash, submittedImageSourceRecords } from "../src/modes/components/image-source-records";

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
});
