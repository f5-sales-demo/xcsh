const view =
	/^\/web\/workspaces\/bot-defense\/namespaces\/([a-z0-9][a-z0-9-]{0,62})\/(manage\/saved_filters|overview\/insights|report\/peer-comparison)$/;

export function botDefenseSurveyRead(path: string, prefix: string) {
	const match = view.exec(path);
	if (!match) return;
	const namespace = match[1]!;
	const bot = `${prefix}/api/shape/bot/namespaces/${namespace}`;
	switch (match[2]) {
		case "manage/saved_filters":
			return {
				namespace,
				path: `${prefix}/api/config/namespaces/${namespace}/filter_sets/find`,
				marker: "Saved Filters",
			} as const;
		case "overview/insights":
			return {
				namespace,
				path: `${bot}/reporting/insight/credential-stuffing-attack`,
				marker: "Insights",
			} as const;
		case "report/peer-comparison":
			return {
				namespace,
				path: `${bot}/v2/reporting/peers/check`,
				marker: "Peer Comparison",
			} as const;
	}
}

export function validBotDefenseSurveyRead(
	body: Record<string, unknown>,
	read: NonNullable<ReturnType<typeof botDefenseSurveyRead>>,
): boolean {
	if (body.namespace !== read.namespace) return false;
	const fields = Object.keys(body).length;
	switch (read.marker) {
		case "Saved Filters":
			return (
				fields === 2 && Array.isArray(body.context_keys) && body.context_keys.every(key => typeof key === "string")
			);
		case "Insights":
			return fields === 3 && typeof body.date === "string" && typeof body.region === "string";
		case "Peer Comparison":
			return fields === 1;
	}
}
