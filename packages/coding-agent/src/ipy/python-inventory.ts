import { createHash } from "node:crypto";
import { lstat, readdir, readlink } from "node:fs/promises";
import { join } from "node:path";

export type PayloadEntry =
	| { file: string; sha256: string }
	| { file: string; link: string }
	| { file: string; directory: true };

export async function fileSha256(file: string): Promise<string> {
	const hash = createHash("sha256");
	for await (const bytes of Bun.file(file).stream()) hash.update(bytes);
	return hash.digest("hex");
}

export async function pythonInventory(root: string): Promise<PayloadEntry[]> {
	const files: PayloadEntry[] = [];
	const visit = async (directory: string, prefix: string): Promise<void> => {
		const children = await readdir(directory);
		for (const name of children.sort()) {
			const full = join(directory, name);
			const file = `${prefix}${name}`;
			const stat = await lstat(full);
			if (stat.isDirectory()) {
				files.push({ file, directory: true });
				await visit(full, `${file}/`);
			} else if (stat.isSymbolicLink()) files.push({ file, link: await readlink(full) });
			else if (stat.isFile()) files.push({ file, sha256: await fileSha256(full) });
			else throw Error("Unexpected entry in xcsh Python payload.");
		}
	};
	if (!(await lstat(root)).isDirectory()) throw Error("Invalid xcsh Python runtime directory.");
	await visit(root, "");
	return files;
}
