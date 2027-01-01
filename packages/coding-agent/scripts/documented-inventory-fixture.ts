import { apiFields } from "../src/tools/xcsh-api-presentation";
import responses from "../test/fixtures/documented-inventory-responses.json";

// Fixed request and presentation examples. Keep them independent of the runtime field contract.
const fixtures: Readonly<Record<string, readonly (readonly unknown[])[]>> = responses;

export function documentedReportFixture(operation: string, namespace: string, tenant: string, secret: string) {
	const fixture = fixtures[operation];
	if (!fixture) throw new Error(`No documented report fixture for ${operation}`);
	const object: Record<string, unknown> = { spec: { write_only_secret: secret } };
	const expand = (value: string) =>
		value.replaceAll("{namespace}", namespace).replaceAll("{tenant}", tenant).replaceAll("{secret}", secret);
	const substitute = (value: unknown): unknown => {
		if (typeof value === "string") return expand(value);
		if (Array.isArray(value)) return value.map(substitute);
		const record = apiFields(value);
		return record
			? Object.fromEntries(Object.entries(record).map(([key, item]) => [expand(key), substitute(item)]))
			: value;
	};
	const markers = fixture.map(([path, raw, label, marker], index) => {
		if (typeof path !== "string" || typeof label !== "string" || typeof marker !== "string")
			throw new Error(`Invalid documented report fixture for ${operation} at field ${index + 1}`);
		const keys = path.split(".");
		const last = keys.pop()!;
		const record = keys.reduce((parent, key) => {
			const child = apiFields(parent[key]) ?? {};
			parent[key] = child;
			return child;
		}, object);
		const value = substitute(raw);
		const fields = apiFields(value);
		record[last] = fields ? { ...fields, ...apiFields(record[last]) } : value;
		return { label, marker: expand(marker) };
	});
	return { object, markers };
}
