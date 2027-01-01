const view =
	/^(\/web\/workspaces\/client-side-defense\/namespaces\/([a-z0-9][a-z0-9-]{0,62})\/monitoring)\/(form-fields(?:\/list)?|network(?:\/all-domains)?|dashboard|script-list(?:\/list)?)$/;
const networkList =
	/^\/web\/workspaces\/client-side-defense\/namespaces\/([a-z0-9][a-z0-9-]{0,62})\/monitoring\/network\/(allow-list|mitigate-list)$/;
const epochSeconds = /^[0-9]+$/;

export function csdNetworkList(path: string, prefix: string) {
	const match = networkList.exec(path);
	if (!match) return undefined;
	const allowed = match[2] === "allow-list";
	return {
		label: allowed ? "Allow List" : "Mitigate List",
		read: `${prefix}/api/shape/csd/namespaces/${match[1]}/${allowed ? "allowed_domains" : "mitigated_domains"}`,
	};
}

export function csdSurveyScope(path: string) {
	const match = view.exec(path);
	if (!match) return undefined;
	if (match[3]!.startsWith("script-list"))
		return {
			namespace: match[2]!,
			landing: `${match[1]}/script-list/list`,
			operation: "scripts",
			marker: "Script List",
			dashboard: false,
		};
	const formFields = match[3]!.startsWith("form-fields");
	const dashboard = match[3] === "dashboard";
	return {
		namespace: match[2]!,
		landing: `${match[1]}/${dashboard ? "dashboard" : formFields ? "form-fields/list" : "network/all-domains"}`,
		operation: formFields ? "formFields" : "detectedDomains",
		marker: dashboard ? "Dashboard" : formFields ? "Form Fields" : "Network",
		dashboard,
	};
}

export function csdSurveyReadPath(prefix: string, scope: NonNullable<ReturnType<typeof csdSurveyScope>>) {
	return `${prefix}/api/shape/csd/namespaces/${scope.namespace}/${scope.operation}`;
}

export function validCsdSurveyRead(body: Record<string, unknown>, namespace: string, dashboard = false): boolean {
	const { start_time: start, end_time: end, page_size, page_number, page_token } = body;
	const hasNamespace = Object.hasOwn(body, "namespace");
	if (
		Object.keys(body).length !== 5 + Number(hasNamespace) + Number(dashboard) ||
		(dashboard && body.risk !== "high") ||
		(hasNamespace && body.namespace !== namespace) ||
		typeof start !== "string" ||
		typeof end !== "string" ||
		!epochSeconds.test(start) ||
		!epochSeconds.test(end)
	)
		return false;
	const startSeconds = Number(start);
	const endSeconds = Number(end);
	return (
		Number.isSafeInteger(startSeconds) &&
		startSeconds > 0 &&
		Number.isSafeInteger(endSeconds) &&
		endSeconds - startSeconds === 86_400 &&
		endSeconds <= Math.floor(Date.now() / 1000) + 120 &&
		page_size === 50 &&
		typeof page_number === "number" &&
		Number.isSafeInteger(page_number) &&
		page_number >= 1 &&
		page_token === ""
	);
}

export function csdScriptReadQuery(postData: string | undefined, namespace: string): string | undefined {
	if (!postData) return;
	try {
		const value: unknown = JSON.parse(postData);
		if (!value || typeof value !== "object" || Array.isArray(value)) return;
		const query = value as Record<string, unknown>;
		if (!validCsdSurveyRead(query, namespace)) return;
		return JSON.stringify([query.namespace, query.start_time, query.end_time, query.page_number]);
	} catch {
		return;
	}
}
