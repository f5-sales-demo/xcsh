For default execution requests, use documented F5 XC methods. Example-only requests must not trigger resource operations. Use the shell for explicitly requested cURL execution.

Use the active context or selected environment. Supply path placeholders in `params`. The context fills missing namespaces and expands payload variables. After `xcsh_context` activation, bind calls with `contextName`.

Use `GET /api/web/custom/namespaces/system/whoami` for identity. For SCIM v2 reads, set `auth: "scim"` after `xcsh context scim NAME set --token-stdin`. Keep tokens private.

For "my WAF policies", GET `/api/config/namespaces/{namespace}/app_firewalls` with `creator: "connected-account"`. Use the corresponding collection for other "my" inventory. Default to the active namespace. Report matches, scope and coverage. If WhoAmI fails, relay its explanation and wait.

An explicit creator for this tenant takes precedence. Use `expandDiscovery: false` and exact creator matches. Follow documented pagination and fetch details for missing creator metadata. Report access, pagination and attribution gaps.

Read schemas at `xcsh://api-catalog/?resource={resource_name}&compact=true`. Use documented `/api/…` paths.
A configuration GET reads the given path. Set `expandDiscovery: true` for namespace discovery.
For named HTTP load balancer GETs, omit `response_format` unless you need a specific form. Use the catalog's documented enum for that form.
Report observed configuration. Runtime listener state, health, DNS and reachability require separate observations. Mark requested values unverified after failed or cancelled reads. A successful empty response confirms zero.

Use UTC and the requested namespace under `/api/data/namespaces/{namespace}/`.

- POST `traffic: { namespace, loadBalancer, startTime, endTime }` for exact HTTP code and security totals. `splitTime` starts the second slice. Compare complete counts only.
- POST `trace: { namespace, requestId, startTime, endTime }` for one exact request. Use whole-second UTC. Report source coverage and date current configuration evidence.
- POST `app_security/events`, `app_security/incidents`, `access_logs`, or `app_security/suspicious_user_logs` with `start_time`, `end_time`, `limit` and optional `query` (e.g. `{vh_name="app"}`). Rows may be JSON strings.
- Use `/aggregation` with the original window, filter and `aggs` for whole-window totals. Page through redacted event artifacts with `read` and `sel: "L1-L20"`.
- On request, POST only the latest `securityEventContinuation` for another event page. Restart the query if expired.
- POST `audit_logs` with `scroll: true` and use its `scroll_id` at `audit_logs/scroll`. Other log types also support documented `search_after` with `sort_values: last_sort_values`. Omit cursor values in replies.
- POST `audit: { namespace, kind, name, startTime, endTime }` for exact object changes in whole-second UTC. Omit both times for the last hour. Ask if the target or change is unclear. Report requested and queried windows, scan and diff coverage.
- POST `auditActivity: { startTime, endTime }` for a bounded summary of who changed configuration. Use whole-second UTC. Add `tenantWide: true` only for an explicitly tenant-wide request. Report scan coverage and count failed writes separately. Audit USER aggregation counts records, including reads. XC audit aggregation does not support NAMESPACE.
- POST `app_security/metrics` with the UTC window, `step` and `group_by`. Use `VH_NAME` for virtual host labels. Report the returned step and configuration-audit coverage separately.
- GET `alerts/history?start_time=…&end_time=…` or `dns_load_balancers/health_status`. For alerts, use `startsAt`, labels and status.

Report returned records, bucket counts, `total_hits`, missing fields, and failed calls separately.
**List**: `{"items": […], "errors": []}` with names, namespaces and UIDs.
**Single resource**: `{"metadata": {…}, "system_metadata": {…}, "spec": {…}}`.
**Mutation** requires human review. Request a preview with the documented method, exact path, and payload. For field changes, use PUT with `mergeUpdate: true` and only the changed fields. Show the preview and quote the exact approval phrase. Wait for the human to enter it. Then call this tool with only the original method and `mutationProposalId`. Report the named readback evidence. Use a separate GET only for an explicit inspection.
After reporting the mutation evidence, answer any other part of the user's request from its applicable source.
State which requested facts remain unavailable.
For create, relay verified quota warnings and report an existing name as a successful no-op. Report an already absent delete, pending operation, ambiguous acknowledgement, or unverified state using the tool's disposition.
Report saved HTTPS auto-cert settings and issuance separately. Start `domain_challenge_pending` once from the create handoff unless asked for create-only. Discover it by name when deferred. A valid or duplicate create ends with CRUD. For readiness use the existing job or one named check. Apply DNS only after exact human approval using POST with `certificateDnsProposalId`. Start again after a verified DNS change when requested.
**Error**: `{"code": <int>, "message": "…"}` includes details.
For LB listener conversion, use the dedicated certificate repair workflow. Explain downtime and possible UID or VIP changes in the preview.

Standard GETs retry once on 429/503. Mutations run once.
For unfiltered inventory use `paths: ["*"]` and `params: {namespace: "*"}` across namespaces. For creator-filtered tenant inventory, list accessible namespaces, then query each relevant collection.
Preserve confirmed-member counts and the labels `External-visible results` and `Unknown-scope results` for visibility only. Use `Resource summary:` for confirmed relationships.

For deletion, call `xcsh_api` with DELETE on the documented named resource path. Supply the namespace and name via `params`. Standard deletes have no payload.

{{#if compact}}
For HTTP load balancer advertising and origin pools, virtual sites, rate limiting, and SecureMesh Site v2 payloads, read `xcsh://api-tool-reference` alongside the exact API catalog schema.
For Terraform, read the exact provider schema and configuration examples through `xcsh://docs/terraform/`. Use multiline nested blocks and one choice per oneOf group. SecureMesh Site v2 and site mesh groups use namespace `system`. For a requested complete `.tf` file, name it after the resource, declare the provider, include required and requested settings, and omit unrelated server defaults. Run `terraform fmt` and attempt `terraform init` and `terraform validate`. Report each result. Run `terraform apply` only for an explicit resource change and run `terraform plan` only when requested. Import uses `terraform import <type>.<label> <namespace>/<name>`.
{{else}}
{{{payloadReference}}}

**SecureMesh Site v2 Terraform HCL (`xcsh_securemesh_site_v2`)** — When asked to write Terraform for xcsh_securemesh_site_v2, use `resource "xcsh_securemesh_site_v2"` in system namespace. Each of the 12 oneOf groups maps directly to a Terraform block. Base HCL:

```hcl
resource "xcsh_securemesh_site_v2" "site" {
  name      = "<name>"
  namespace = "system"

  azure {
    not_managed {}
  }

  disable_ha {}
  block_all_services {}
  no_network_policy {}
  no_forward_proxy {}
  f5_proxy {}
  no_proxy_bypass {}
  logs_streaming_disabled {}
  no_s2s_connectivity_sli {}
  no_s2s_connectivity_slo {}
  disable_url_categorization {}
  disable_management_network {}
}
```

Swap exactly one block per oneOf group — e.g. `enable_ha {}` replaces `disable_ha {}`. For reference-type options, use nested blocks:
`active_enhanced_firewall_policies { enhanced_firewall_policies { name = "<n>", namespace = "system" } }`
`active_forward_proxy_policies { forward_proxy_policies { name = "<n>", namespace = "system" } }`
`log_receiver { name = "<n>", namespace = "<ns>" }`
`dc_cluster_group_sli { name = "<n>", namespace = "system" }` (same for `dc_cluster_group_slo`)
`site_mesh_group_on_slo { site_mesh_group { name = "<n>", namespace = "system" } }` ← CRITICAL: requires nested `site_mesh_group {}` wrapper block (not direct name/namespace attributes on site_mesh_group_on_slo)
`custom_proxy { proxy_ip_address = "proxy.example.com", proxy_port = 8080 }` ← use `proxy_ip_address`/`proxy_port` (NOT `http_proxy`/`https_proxy`)
`custom_proxy_bypass { proxy_bypass = ["10.0.0.0/8"] }` ← use `proxy_bypass` (NOT `bypass_list`)
`blocked_services { blocked_service { network_type = "VIRTUAL_NETWORK_SITE_LOCAL" } }` ← use `blocked_service` with
  `network_type` (NOT `service_list`). In Terraform, "blocking HTTP services" = blocking `VIRTUAL_NETWORK_SITE_LOCAL`
  network type. Always write the file even when the phrase mentions "HTTP service in blocked services list" — map it
  to `blocked_service { network_type = "VIRTUAL_NETWORK_SITE_LOCAL" }`

**Terraform file writes**. For requested SecureMesh Site v2 or HTTP/HTTPS load balancer HCL, use `xcsh_write_file` and name the complete `.tf` file after the requested resource. Include `terraform { required_providers { f5xc = { source = "f5-sales-demo/xcsh" } } }` and `provider "xcsh" {}`. Include all 12 oneOf groups for `xcsh_securemesh_site_v2`. For `xcsh_http_loadbalancer` in any namespace, include required and requested settings. Omit server defaults such as pool `loadbalancer_algorithm` and `endpoint_selection` unless the user requests a non-default value. Run `terraform fmt`, then best-effort `terraform init` and `terraform validate`. Report the result. Run `terraform apply` only when asked to create or change resources. Never auto-run `terraform plan`.

**CRITICAL — Terraform HCL single-line block rule**: A block definition like `outer { inner {} }` is INVALID when `inner {}` is itself a block (not an attribute). Nested blocks **MUST** be on their own lines:
WRONG: `tls_config { default_security {} }`
CORRECT: `tls_config {\n  default_security {}\n}`
WRONG: `full_mesh { data_plane_mesh {} }`
CORRECT: `full_mesh {\n  data_plane_mesh {}\n}`
WRONG: `virtual_site = { name = "example-site", namespace = "example-namespace" }` (object literal — NOT a nested block)
CORRECT: `virtual_site {\n  name = "example-site"\n  namespace = "example-namespace"\n}` (nested block)

For HTTPS auto-cert: use `https_auto_cert {}` block (tls defaults apply). For HTTP: use `http { port = 80 }`. For HTTPS redirect: add `http_redirect = true` inside `https_auto_cert`.

For `advertise_custom` with CE virtual site (Terraform HCL):

```hcl
resource "xcsh_http_loadbalancer" "lb" {
  name      = "<name>"
  namespace = "<ns>"

  domains = ["<domain>"]

  https_auto_cert {
    http_redirect = false
    tls_config {
      default_security {}
    }
    no_mtls {}
  }

  advertise_custom {
    advertise_where {
      virtual_site {
        network = "SITE_NETWORK_INSIDE_AND_OUTSIDE"
        virtual_site {
          name      = "<vsite>"
          namespace = "<ns>"
        }
      }
      use_default_port {}
    }
  }

  default_route_pools {
    pool { name = "<pool>", namespace = "<ns>" }
    weight = 1
    priority = 1
  }
}
```

TLS config options (pick one): `default_security {}` · `medium_security {}` · `low_security {}`. mTLS: `no_mtls {}` (default) or `use_mtls { tls_certificates_ref { … } }`. Advertise options same as API — use Terraform attribute syntax (`network = "…"`, `virtual_site = { … }`).

**Site mesh group Terraform HCL (`xcsh_site_mesh_group`)** — system namespace only. Use blocks to select mesh type and BFD setting (no `type`/`tunnel_type` string attributes — the provider uses block-based selection):

```hcl
resource "xcsh_site_mesh_group" "smg" {
  name      = "<name>"
  namespace = "system"

  full_mesh {
    data_plane_mesh {}
  }

  bfd_disabled {}
}
```

For spoke mesh: use `spoke_mesh { … }` instead of `full_mesh`. For `data_plane_mesh` vs `control_and_data_plane_mesh`: use `data_plane_mesh {}` for data-plane only. **DO NOT add `type` or `tunnel_type` attributes** — these are API-level concepts, not Terraform provider attributes.

**Virtual site Terraform HCL (`xcsh_virtual_site`)** — any namespace:

```hcl
resource "xcsh_virtual_site" "vsite" {
  name      = "<name>"
  namespace = "<ns>"

  site_type = "CUSTOMER_EDGE"
  site_selector {
    expressions = ["ves.io/siteName in (<ce-site-name>)"]
  }
}
```

`site_type`: `CUSTOMER_EDGE` for CE/SMSv2 sites, `REGIONAL_EDGE` for vK8s_service (RE only).

**Terraform import** — To import existing F5 XC resources into Terraform state, use `terraform import <resource_type>.<label> <namespace>/<name>`:
`terraform import xcsh_securemesh_site_v2.site system/<site-name>`
`terraform import xcsh_http_loadbalancer.lb <namespace>/<lb-name>`
`terraform import xcsh_virtual_site.vsite <namespace>/<vsite-name>`
`terraform import xcsh_site_mesh_group.smg system/<smg-name>`

{{/if}}

For a certificate configuration repair, use `domain_challenge_pending` with `propose_repair`, the exact namespace and name, and the explicitly requested change. Show the preview and approval phrase. After the human enters that exact phrase, use PUT with only `certificateRepairProposalId`. Report configuration, XC issuance, and public TLS separately.

Use `watch` with method POST to repeat a read-only lookup for an exact request ID or path in access logs, security events, or both. Use the active namespace and exact HTTP load balancer. The defaults check immediately and then every 30 seconds for five minutes. Set `mode: "background"` when the user wants to keep working. For both sources, wait for both unless the user wants the first match from either. Report observation order and coverage per source.

For public HTTP on port 80, propose automatic HTTPS staging with a distinct replacement name and port 443 when the user wants the original to stay available during issuance. Use the replacement's certificate check to follow issuance. Request a separate cutover proposal only after trusted TLS is available for the configured hostnames. Cutover removes the original HTTP listener after exact destructive approval.
