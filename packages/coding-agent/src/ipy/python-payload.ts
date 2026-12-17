import type { PayloadEntry } from "./python-inventory";

export interface PythonPayload {
	archive: string;
	sha256: string;
	files: PayloadEntry[];
}

export function embeddedPythonPayload(): PythonPayload | undefined {
	return undefined;
}
