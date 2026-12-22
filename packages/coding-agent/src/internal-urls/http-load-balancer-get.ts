import { API_SPEC_DATA } from "./api-spec-index.generated";
import type { OpenAPISpec } from "./api-spec-types";

export const HTTP_LOAD_BALANCER_GET_PATH = "/api/config/namespaces/{namespace}/http_loadbalancers/{name}";

const virtual = API_SPEC_DATA.virtual as OpenAPISpec | undefined;
const parameter = virtual?.paths[HTTP_LOAD_BALANCER_GET_PATH]?.get?.parameters?.find(
	entry => entry.in === "query" && entry.name === "response_format",
);
const schema = parameter?.schema as { readonly enum?: readonly string[] } | undefined;
export const HTTP_LOAD_BALANCER_RESPONSE_FORMATS = schema?.enum ?? [];

export function hasInvalidHttpLoadBalancerResponseFormat(url: URL): boolean {
	if (!/^\/api\/config\/namespaces\/[^/]+\/http_loadbalancers\/[^/]+\/?$/.test(url.pathname)) return false;
	const [value, ...duplicates] = url.searchParams.getAll("response_format");
	if (value === undefined) return false;
	// XC also accepts numeric protobuf values. The OpenAPI enum documents their wire names.
	return (
		duplicates.length > 0 ||
		(HTTP_LOAD_BALANCER_RESPONSE_FORMATS.length > 0 &&
			!/^\d+$/.test(value) &&
			!HTTP_LOAD_BALANCER_RESPONSE_FORMATS.includes(value))
	);
}
