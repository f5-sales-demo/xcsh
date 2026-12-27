export const regionalEdgesPath = `/api/config/namespaces/system/sites?${new URLSearchParams({
	label_filter: "ves.io/siteType in (ves-io-re)",
	report_fields: "coordinates",
})}`;
