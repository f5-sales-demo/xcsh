import type { ImageContent } from "@f5-sales-demo/pi-ai";
import { isBlobRef, resolveImageData } from "../../session/blob-store";
import type { SessionManager } from "../../session/session-manager";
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

/** Original pixels are for display only; model transport content remains unchanged. */
export function submittedImageDisplaySources(input: SubmittedUserInput): ImageContent[] {
	const records = submittedImageSourceRecords({ ...input, acceptedImageIndices: undefined });
	return (input.images ?? []).map((image, index) => {
		const record = records.find(candidate => candidate.index === index);
		const source = record && input.draft?.sources[record.source.data.slice("blob:sha256:".length)];
		return source ? { type: "image", data: source.data, mimeType: source.mimeType } : image;
	});
}

export async function resolveRetainedImageSource<
	T extends {
		data: string;
		mimeType: string;
		label: string;
		key?: string;
	},
>(manager: Pick<SessionManager, "getEntries" | "getBlobStore" | "readImageSourceRecovery">, image: T): Promise<T> {
	const key = image.key?.match(/^user:(\d+):(\d+)$/);
	if (!key) return image;
	const modelHash = new Bun.CryptoHasher("sha256").update(Buffer.from(image.data, "base64")).digest("hex");
	for (const entry of [...manager.getEntries()].reverse()) {
		if (entry.type !== "custom" || entry.customType !== "image-sources") continue;
		const data = entry.data as
			| {
					messageTimestamp?: number;
					optimisticTimestamp?: number;
					images?: { index: number; label: string; modelHash: string; source: ImageContent }[];
			  }
			| undefined;
		if (data?.messageTimestamp !== Number(key[1]) && data?.optimisticTimestamp !== Number(key[1])) continue;
		const original = data?.images?.find(source => source.index === Number(key[2]) && source.modelHash === modelHash);
		if (!original) continue;
		let resolved = await resolveImageData(manager.getBlobStore(), original.source.data);
		if (isBlobRef(resolved)) {
			const hash = resolved.slice("blob:sha256:".length);
			const source = await manager.readImageSourceRecovery(hash);
			if (!source) throw new Error("Image source unavailable");
			resolved = source.data;
		}
		if (
			isBlobRef(original.source.data) &&
			new Bun.CryptoHasher("sha256").update(Buffer.from(resolved, "base64")).digest("hex") !==
				original.source.data.slice("blob:sha256:".length)
		)
			throw new Error("Image source integrity mismatch");
		return { ...image, data: resolved, mimeType: original.source.mimeType, label: original.label };
	}
	return image;
}
