import type { PluginSection, PluginView } from "@f5-sales-demo/pi-agent-core/plugin-presentation";
import { Text, visibleWidth } from "@f5-sales-demo/pi-tui";
import type { RenderResultOptions } from "../extensibility/custom-tools/types";
import { presentation } from "../extensibility/presentation";
import { PluginViewComponent } from "../modes/components/plugin-view";
import { type IamCollection, iamCollections } from "../services/xcsh-iam-paths";
import { type IamToolReport, type IamToolResult, isIamToolReport } from "./xcsh-iam";

const tables: Record<IamCollection, [string, string][]> = {
	users: [
		["name", "User ID"],
		["type", "Type"],
		["userName", "User Name"],
		["namespaces", "Namespaces"],
		["groups", "Groups"],
		["lastLogin", "Last Login"],
		["status", "Status"],
	],
	groups: [
		["name", "Group Name"],
		["description", "Group Description"],
		["type", "Type"],
		["users", "Users"],
		["namespaces", "Namespaces"],
	],
	roles: [
		["name", "Name"],
		["apiGroups", "API Groups"],
		["assignedTo", "Assigned To"],
	],
	tenantAccess: [
		["name", "Name"],
		["tenantId", "Tenant ID"],
		["description", "Description"],
		["groups", "Allowed Groups"],
		["status", "Status"],
	],
	apiGroups: [
		["name", "Name"],
		["elements", "Elements"],
	],
	serviceCredentials: [
		["name", "Name"],
		["email", "Credential Email"],
		["type", "Type"],
		["namespaces", "Namespaces"],
		["groups", "Groups"],
		["created", "Creation Date"],
		["expiry", "Expiry Date"],
	],
};

function valueText(value: unknown): string {
	if (value == null) return "Unavailable";
	if (Array.isArray(value)) return value.length ? value.join(", ") : "None";
	return String(value) || "—";
}

function displayRows(rows: Record<string, unknown>[], entries: [string, string][], width: number): PluginSection[] {
	const columns = entries.map(([key, label]) => ({ key, label, minWidth: visibleWidth(label) }));
	const minWidth = columns.reduce((sum, column) => sum + column.minWidth + 3, 1);
	if (!rows.length) return [];
	if (width >= Math.max(56, minWidth)) {
		const values = rows.map(row => Object.fromEntries(entries.map(([key]) => [key, valueText(row[key])])));
		return [{ ...presentation.table(values, columns), layout: "spans" }];
	}
	return rows.map(row =>
		presentation.fields(
			Object.fromEntries(entries.map(([key, label]) => [label, valueText(row[key])])),
			undefined,
			"all",
		),
	);
}

function formatAssignments(value: IamToolReport["rows"][number][string]): string | null {
	if (!Array.isArray(value)) return null;
	return (
		value
			.flatMap(item => (typeof item === "object" && "role" in item ? [`${item.namespace} (${item.role})`] : []))
			.join(", ") || "None"
	);
}

export function iamReportView(
	report: IamToolReport,
	width: number,
	expanded: boolean,
	consoleLinks = true,
): PluginView {
	const title = report.collection ? iamCollections[report.collection].label : "IAM overview";
	const { inventory, matched, returned } = report.counts;
	const count =
		matched === null
			? report.availability
				? `${returned} collections`
				: "Inventory unavailable"
			: report.lookup === "not-found"
				? "No matching record"
				: returned === matched
					? `${matched} ${matched === 1 ? "record" : "records"}${inventory !== matched ? ` · ${inventory} in inventory` : ""}`
					: `${returned} shown · ${matched} matched${inventory !== matched ? ` · ${inventory} in inventory` : ""}`;
	const warnings = [...report.warnings];
	if (report.page?.next) warnings.push(`More rows are available on page ${report.page.next}.`);
	const sections: PluginSection[] = [];
	if (report.availability) {
		sections.push(
			...displayRows(
				report.availability.map(({ collection, count, completeness }) => ({
					collection: iamCollections[collection].label,
					count,
					completeness,
				})),
				[
					["collection", "Collection"],
					["count", "Count"],
					["completeness", "Availability"],
				],
				width,
			),
		);
	} else if (report.collection) {
		const collection = report.collection;
		const rows = report.rows.map(row => ({
			...row,
			assignedTo: `${valueText(row.directUsers)} direct users · ${valueText(Array.isArray(row.groups) ? row.groups.length : null)} groups`,
		}));
		sections.push(...displayRows(rows, tables[collection], width));
		if (expanded || report.lookup === "found" || (width < 90 && collection === "serviceCredentials")) {
			for (const row of report.rows) {
				const details: Record<string, string> = {};
				if (collection === "users") {
					details["Tenant Owner"] = valueText(row.tenantOwner == null ? null : row.tenantOwner ? "Yes" : "No");
				}
				if (collection === "users" || collection === "groups" || collection === "serviceCredentials") {
					details["Configured Namespace Roles"] = valueText(formatAssignments(row.assignments));
				}
				if (collection === "serviceCredentials") details.Status = valueText(row.status);
				if (collection === "groups" && report.lookup === "found") details.Members = valueText(row.members);
				if (collection === "roles") {
					details["Assigned Groups"] = valueText(row.groups);
					details["Configured Namespaces"] = valueText(row.namespaces);
				}
				if (Object.keys(details).length) sections.push(presentation.fields(details, row.name, "all"));
				if (collection === "apiGroups" && Array.isArray(row.elementRefs)) {
					const elements = row.elementRefs.flatMap(element =>
						typeof element === "object" && "name" in element ? [element] : [],
					);
					sections.push(
						...displayRows(
							elements,
							[
								["name", "Element"],
								["methods", "Methods"],
								["pathRegex", "Path Expression"],
							],
							width,
						),
					);
				}
			}
		}
	}
	if (consoleLinks && report.consoleLinks.length) {
		sections.push({
			kind: "markdown",
			text: report.consoleLinks.map(link => `[Open ${link.label} in Console](${link.url})`).join(" · "),
		});
	}
	return {
		summary: `${title} · Tenant ${report.scope.tenant ?? "unavailable"} · ${count}`,
		warnings,
		sections,
	};
}

export function formatIamReportText(result: Pick<IamToolResult, "content" | "details">, width: number): string {
	const report = result.details;
	if (!isIamToolReport(report)) {
		const content = result.content[0];
		return content?.type === "text" ? content.text : "";
	}
	const card = new PluginViewComponent(columns => iamReportView(report, columns, false, false), false, true);
	const links = report.consoleLinks.map(link => `Open ${link.label} in Console: ${link.url}`);
	return [...card.render(width).map(line => Bun.stripANSI(line).trimEnd()), ...links].join("\n");
}

export const xcshIamRenderer = {
	inline: true,
	mergeCallAndResult: true,
	renderCall: () => new Text("Reading XC IAM", 0, 0),
	renderResult(result: IamToolResult, options: RenderResultOptions) {
		const report = result.details;
		if (!isIamToolReport(report)) {
			const content = result.content[0];
			return new Text(content?.type === "text" ? content.text : "", 0, 0);
		}
		return new PluginViewComponent(width => iamReportView(report, width, options.expanded), options.expanded, true);
	},
};
