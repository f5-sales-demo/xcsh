import type { DocumentedInventoryField } from "../src/services/documented-inventory-contract";
import { apiFields } from "../src/tools/xcsh-api-presentation";

const fixtureValue = {
	number: 739,
	duration: "923s",
	"integer-string": "483",
	name: "verified-setting",
	version: "9.2024.6",
	"display-name": "Example Group",
	ip: "192.0.2.37",
	cidr: "198.51.100.0/24",
	timestamp: "2032-03-04T05:06:07Z",
	hostname: "setting.example.test",
} as const;

function sample(field: DocumentedInventoryField, namespace: string, tenant: string, secret: string) {
	const reference = { name: "verified-reference", namespace, tenant };
	const name = `${namespace}/${reference.name}`;
	switch (field.format) {
		case "reference":
			return { value: reference, marker: name };
		case "references":
			return {
				value: [
					reference,
					{ name: secret, namespace, tenant },
					{ name: "foreign-reference", namespace, tenant: "other-tenant" },
				],
				marker: name,
			};
		case "count":
			return { value: Array.from({ length: 7 }, () => secret), marker: "7" };
		case "map-count":
			return { value: { [secret]: secret, fixture: secret }, marker: "2" };
		case "presence":
			return { value: { write_only_secret: secret }, marker: "Configured" };
		case "enum":
			return { value: field.values[0], marker: field.values[0]! };
		case "boolean":
			return { value: true, marker: "Yes" };
		default:
			return { value: fixtureValue[field.format], marker: String(fixtureValue[field.format]) };
	}
}

export function documentedReportFixture(
	fields: readonly DocumentedInventoryField[],
	namespace: string,
	tenant: string,
	secret: string,
) {
	const object: Record<string, unknown> = { spec: { write_only_secret: secret } };
	const markers = fields.map(field => {
		const { value, marker } = sample(field, namespace, tenant, secret);
		const keys = field.path.split(".");
		const last = keys.pop()!;
		const record = keys.reduce((parent, key) => {
			const child = apiFields(parent[key]) ?? {};
			parent[key] = child;
			return child;
		}, object);
		const fields = apiFields(value);
		record[last] = fields ? { ...fields, ...apiFields(record[last]) } : value;
		return { label: field.label, marker };
	});
	return { object, markers };
}
