import type { ImageContent } from "@f5-sales-demo/pi-ai";
import type { SubmittedUserInput } from "../types";

export function imageHash(image: ImageContent): string {
	return new Bun.CryptoHasher("sha256").update(Buffer.from(image.data, "base64")).digest("hex");
}

export function submittedImageSourceRecords(input: SubmittedUserInput) {
	const available = (input.images ?? []).map((image, index) => ({ hash: imageHash(image), index }));
	return (input.draft?.attachments ?? []).flatMap(attachment => {
		const modelHash = input.imageModels?.[attachment.id];
		const source = input.draft?.sources[attachment.source];
		const position = available.findIndex(image => image.hash === modelHash);
		if (position < 0 || !source || !modelHash) return [];
		const { index } = available.splice(position, 1)[0]!;
		return [
			{
				id: attachment.id,
				label: attachment.label,
				modelHash,
				index: input.acceptedImageIndices?.[index] ?? index,
				source: { type: "image" as const, mimeType: source.mimeType, data: `blob:sha256:${attachment.source}` },
			},
		];
	});
}
