import type { FileHandle } from "node:fs/promises";

/** Read from a previously verified regular file, with a hard limit even if it grows. */
export async function readBoundedFile(file: FileHandle, size: number, limit: number): Promise<Buffer> {
	if (size > limit) throw new Error("File exceeds the reader size limit.");
	const bytes = Buffer.allocUnsafe(size + 1);
	let offset = 0;
	while (offset < bytes.length) {
		const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset);
		if (!bytesRead) break;
		offset += bytesRead;
	}
	if (offset > size) throw new Error("File changed during the read. Reopen to retry.");
	return bytes.subarray(0, offset);
}
