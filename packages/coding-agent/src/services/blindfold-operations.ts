const publicMaterial = ["publicKey", "policyDocument"] as const;
const certificateInput = ["cert", "key", "bundle", "passphraseEnv"] as const;
const target = ["name", "namespace"] as const;
const deployed = [...certificateInput, ...target, "policy", "dryRun"] as const;
const output = ["outputFile", "resultFile"] as const;

interface OperationDefinition {
	arguments: readonly string[];
	required?: readonly string[];
	exclusiveInputs?: readonly (readonly string[])[];
	offline?: boolean;
	resource?: boolean;
	mutates?: boolean;
	effect: string;
	result: string;
}

export const blindfoldOperations = {
	"public-key": {
		arguments: output,
		effect: "Retrieve the selected tenant's public encryption key. Set outputFile to retain the document.",
		result: "Public retrieval status, tenant, and artifact paths.",
	},
	policy: {
		arguments: [...output, ...target, "policy"],
		effect: "Retrieve a policy document. Use policy (namespace/name) or separate namespace and name.",
		result: "Public retrieval status, tenant, and artifact paths.",
	},
	encrypt: {
		arguments: [...output, ...publicMaterial, "input", "policy"],
		required: ["input", "outputFile"],
		offline: true,
		effect: "Encrypt a local secret file into a new owner-only artifact.",
		result: "Public preparation status, tenant, material source, and artifact paths.",
	},
	certificate: {
		arguments: [...output, ...publicMaterial, ...deployed],
		required: ["name", "outputFile"],
		exclusiveInputs: [["bundle"], ["cert", "key"]],
		offline: true,
		resource: true,
		effect: "Prepare a certificate manifest in a new owner-only artifact without creating a tenant resource.",
		result: "Public preparation status, target, leaf SHA-256 fingerprint, expiry, algorithm, and artifact paths.",
	},
	create: {
		arguments: [...output, ...deployed],
		required: ["name"],
		exclusiveInputs: [["bundle"], ["cert", "key"]],
		resource: true,
		mutates: true,
		effect: "Create a named certificate if absent, then verify the write by named readback.",
		result: "Public acceptance status, target, leaf SHA-256 fingerprint, expiry, algorithm, and artifact paths.",
	},
	replace: {
		arguments: [...output, ...deployed],
		required: ["name"],
		exclusiveInputs: [["bundle"], ["cert", "key"]],
		resource: true,
		mutates: true,
		effect: "Rotate an existing named certificate while preserving its other options, then verify by named readback.",
		result: "Public acceptance status, target, leaf SHA-256 fingerprint, expiry, algorithm, and artifact paths.",
	},
	inspect: {
		arguments: [...target, "resultFile"],
		required: ["name"],
		resource: true,
		effect: "Read a named certificate in the admitted namespace.",
		result:
			"Present or absent status and public target. Inline certificate chains also yield the leaf SHA-256 fingerprint and expiry.",
	},
	delete: {
		arguments: [...target, "resultFile"],
		required: ["name"],
		resource: true,
		mutates: true,
		effect: "Delete the named certificate if present and verify absence by named readback.",
		result: "Deleted or absent status and public target.",
	},
	ensure: {
		arguments: [...output, ...deployed, "file"],
		exclusiveInputs: [["file"], ["name", "bundle"], ["name", "cert", "key"]],
		resource: true,
		mutates: true,
		effect:
			"Converge a version 1 manifest or named certificate while reusing unchanged ciphertext. For file input, namespace may be asserted separately.",
		result: "Public acceptance or unchanged status, target, and artifact paths.",
	},
} satisfies Record<string, OperationDefinition>;

export type BlindfoldOperation = keyof typeof blindfoldOperations;
export const BLINDFOLD_OPERATIONS = Object.keys(blindfoldOperations) as BlindfoldOperation[];

export function blindfoldOperation(operation: BlindfoldOperation): OperationDefinition {
	return blindfoldOperations[operation];
}

export function validateBlindfoldToolArguments(
	args: { operation: BlindfoldOperation } & Record<string, unknown>,
): boolean {
	const definition = blindfoldOperation(args.operation);
	const has = (key: string) => Boolean(args[key]);
	const offline = has("publicKey") && has("policyDocument");
	if (has("publicKey") !== has("policyDocument"))
		throw new Error("Public key and policy document paths must be supplied together");
	if (offline && has("policy")) throw new Error("Offline preparation uses the supplied policy document");
	if (offline && has("expectLoginProfile")) throw new Error("Offline preparation does not select a context");
	if (offline && definition.resource && !has("namespace"))
		throw new Error("Offline certificate preparation requires namespace");
	for (const [key, value] of Object.entries(args)) {
		if (key !== "operation" && key !== "expectLoginProfile" && !definition.arguments.includes(key))
			throw new Error(`Argument ${key} is unsupported for Blindfold ${args.operation}`);
		if (value === "") throw new Error(`Blindfold argument ${key} must be nonempty`);
	}
	for (const key of definition.required ?? []) {
		if (!has(key)) throw new Error(`Blindfold ${args.operation} requires ${key}`);
	}
	if (args.operation === "policy" && has("policy") && (has("namespace") || has("name")))
		throw new Error("Cannot combine policy with explicit namespace/name");
	if (args.operation === "encrypt" && args.input === "-")
		throw new Error("Assistant encryption requires an input file path");
	const groups = definition.exclusiveInputs;
	if (groups) {
		const fields = [...new Set(groups.flat())];
		if (!groups.some(group => fields.every(field => group.includes(field) === has(field)))) {
			throw new Error(
				`Supply exactly one input combination: ${groups.map(group => group.join(" + ")).join(" or ")}`,
			);
		}
	}
	return offline;
}

export function describeBlindfoldOperation(operation: BlindfoldOperation): string {
	const definition = blindfoldOperation(operation);
	const requirements = [
		definition.required?.length ? `Required: ${definition.required.join(", ")}.` : "",
		definition.exclusiveInputs
			? `Supply exactly one input combination: ${definition.exclusiveInputs.map(group => group.join(" + ")).join(" or ")}.`
			: "",
		definition.offline
			? `For offline preparation supply both publicKey and policyDocument paths and omit expectLoginProfile.${definition.resource ? " Set namespace explicitly." : ""}`
			: "",
		definition.resource ? "Online resource namespace must match the admitted namespace." : "",
		definition.mutates ? "Plan Mode blocks this operation." : "Plan Mode permits reads without artifact writes.",
		definition.arguments.includes("dryRun") ? "Set dryRun to client to suppress tenant writes." : "",
	];
	return [
		`# xcsh_blindfold operation: ${operation}`,
		definition.effect,
		`Arguments: operation, expectLoginProfile (optional active login profile ID assertion), ${definition.arguments.join(", ")}.`,
		"Online calls use the admitted tenant credentials. Select and verify the intended context first.",
		...requirements,
		"Use file paths for material and a variable name for passphraseEnv. Output paths must be new. Keep private inputs and ciphertext out of conversation.",
		`Result: ${definition.result}`,
	]
		.filter(Boolean)
		.join("\n\n");
}
