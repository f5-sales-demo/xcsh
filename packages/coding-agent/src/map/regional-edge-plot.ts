import { object, text } from "../services/statuspage/statuspage";
import { type MapLocationV1, validateMapLocationV1 } from "./types";

export function regionalEdgePlotLocations(report: unknown): MapLocationV1[] {
	const records = object(object(report).facts).location_records;
	if (!Array.isArray(records)) return [];
	return records.map((raw, index) => {
		const record = object(raw);
		const component = object(record.component);
		const candidate = text(component.id)
			.replace(/[^A-Za-z0-9_.:-]+/g, "-")
			.replace(/^[-.]+|[-.]+$/g, "");
		const id = /^[A-Za-z0-9]/.test(candidate) ? candidate.slice(0, 128) : `regional-edge-${index + 1}`;
		return validateMapLocationV1({
			...object(record.coordinate_evidence),
			id,
			label: text(component.name) || `Regional Edge ${index + 1}`,
		});
	});
}
