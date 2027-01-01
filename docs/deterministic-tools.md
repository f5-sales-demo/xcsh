# Deterministic commands and packaged Python

Use these commands for structured results from scripts and pipelines.

```sh
xcsh cve search --query 'CVE-2024-3094'
xcsh waf coverage --login-profile "$login_profile" --namespace "$namespace" --app "$app" --query 'CVE-2024-3094'
xcsh json filter --array /items --where /status --equals '"active"' < results.json
```

CVE search reads public authorities directly. WAF coverage requires a saved F5 login
profile and evaluates the effective configuration in the named namespace and
application. Use a collection-qualified application such as
`http_loadbalancers/my-app` when names are ambiguous. The output includes source
availability, the catalog version when available, and the assessment time.
Coverage describes configuration and associated evidence.

Use `--snapshot-out FILE` to save the evidence from a live assessment, then run
the same command with `--snapshot-in FILE` to replay it offline. Replay uses the
original assessment time, including when checking policy rule expiry. The
snapshot is written to a new private file and may contain private application
configuration. Retain it according to the evidence requirements of the
assessment.

JSON filter uses RFC 6901 pointers. An empty pointer selects the whole value.
The command preserves array order and distinguishes a missing field from
`null`. Exit status is 0 for completed results, 2 for invalid input, and 1
for execution or prerequisite failures.

## Python

The Homebrew app and standalone executables include isolated CPython and its
standard library. Python cells share variables within one tool call. Every new
call starts in a fresh process. Keep dependent cells in the same call or
explicitly save data to a workspace file for later calls.

Images that ship the verified Jupyter capability can use
`python.backend=jupyter` for persistent kernels. Select
`python.backend=one-shot` for independent processes in those images.
`python.toolMode=bash-only` disables the model's Python tool.
