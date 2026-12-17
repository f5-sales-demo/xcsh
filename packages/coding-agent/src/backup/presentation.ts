import type { BackupSummary } from "./service";

export function backupReport(summary: BackupSummary): string {
	const { selection } = summary;
	const filters = [
		...(selection.namespaces?.map(value => `namespace ${value}`) ?? []),
		...(selection.kinds?.map(value => `kind ${value}`) ?? []),
		...(selection.excludeNamespaces?.map(value => `exclude namespace ${value}`) ?? []),
		...(selection.excludeKinds?.map(value => `exclude kind ${value}`) ?? []),
	];
	const selected =
		selection.mode === "resource"
			? [selection.namespace, selection.kind, selection.name].filter(Boolean).join("/")
			: filters.join(", ");
	return [
		`Tenant  ${summary.tenant}`,
		"Selection  " +
			selection.mode +
			(selected ? ` · ${selected}` : "") +
			(selection.includeDependencies ? " · include dependencies" : ""),
		`Result  ${summary.status}`,
		...(summary.namespaces !== undefined ? [`Namespaces discovered  ${summary.namespaces}`] : []),
		`Kinds assessed  ${summary.coveredKinds}`,
		"Files  " +
			summary.files.manifest +
			" manifests · " +
			summary.files.settings +
			" settings · " +
			summary.files.fragment +
			" fragments",
		...Object.entries(summary.issues)
			.sort(([a], [b]) => a.localeCompare(b))
			.map(([issue, count]) => `${count} ${issue}`),
		...(summary.path ? [`Bundle  ${summary.path}`] : []),
	].join("\n");
}
