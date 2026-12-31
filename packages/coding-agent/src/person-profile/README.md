# Private person and computer profiles

`PersonProfileService` and `MachineProfileService` own one OS user's private
runtime profiles. They are shared across projects, models, accounts and transports;
callers cannot select another user's store. `xcsh://user` and
`xcsh://computer` are side-effect-free resources with `/schema` routes, while
`xcsh://about` describes xcsh and gives the running build and active model.

The computer resource retains the saved `facts` and adds `current` for live
runtime observations plus `savedObservations` for snapshot freshness. For OS,
architecture, shell and terminal, read `current` first. A missing live value
means the runtime could not observe it. Use explicit refresh to collect hardware.

Direct identity questions display profile values locally. Model tool calls
receive value-free results, including during explicit reads of the profile
resources. Profile tools return state and revision for subsequent operations.
Ask `Show my personal profile` to see saved facts, linked accounts and
source-labelled profile details, or `Show my linked accounts` to see the
saved provider identities. Identical display rows appear once, and the store
keeps each account association for its scope and provenance. Use the provider's
account status to check the active credential.
In a tenant session, both profile answers render only for the local terminal
submission. Shared events and the tenant journal carry a value-free receipt.
Bare `Who am I?` still identifies the authenticated XC account.

## Storage and recovery

The only supported persisted format is the versioned typed envelope defined by
`schema.ts` and `machine-profile.ts`. Unversioned, malformed, unsupported,
oversized or insecure files fail closed with domain-specific, value-free error
codes. xcsh never migrates, salvages, quarantines, backs up or silently deletes
an invalid profile.

`xcsh profile status [--json]` reports only missing, ready or invalid state,
schema version, permissions and a sanitized reason. `xcsh profile reset
person|computer|all` is the human recovery boundary: it locks and revalidates
exact owned regular-file targets, refuses symlinks and ownership mismatches, and
deletes no unrelated path. Interactive use requires confirmation;
non-interactive use requires `--yes`. Missing targets succeed idempotently. The
next normal startup reconstructs selected profiles through discovery.

Writes create a `0700` directory and atomic `0600` file, reject non-owned paths,
use no-follow reads, bound document size, serialize processes through locks,
check revisions and fsync before rename. Person and computer failures are
independent.

## Ownership, learning and discovery

Facts use Schema.org Person vocabulary where applicable. Every established field
has owner, source and observation time. Explicit user statements and corrections
use `update`; collected or inferred information uses `observe`. User corrections
retain ownership. `additionalProperty` entries have independent provenance and
suppression. Forget removes selected values and evidence while retaining only a
value-free suppression timestamp, preventing automatic rediscovery until an
explicit user update.

CLI sessions attach to one process-wide coordinator keyed by person and computer
paths. Startup, before-input and periodic requests join one in-flight refresh.
Independent collectors run with bounded concurrency, source failures remain
isolated, and five-minute person plus daily computer freshness avoid needless
work. Plan mode and cancellation prevent commits. Salesforce, GitHub, GitHub
email, Git, system, Azure, AWS, Google Cloud, GitLab, machine and extension
collectors remain supported. Per-source diagnostics contain status,
attempt/success time and duration, never values or raw output.

Extensions with an integration pass a `profile(value)` mapper to
`pi.integrations.register()`. The loader registers that mapper as a Person
collector and uses the ready integration snapshot as its input. Explicit plugin
setup reconciles the registered collectors when it sets up a new credential or
reuses a ready integration that discloses profile fields. Extensions with an independent profile
source use `pi.personProfile.registerCollector()` and
`pi.personProfile.unregisterCollector()`. Both feed the same service for
validation, provenance, conflict handling and selective forgetting.
`pi.personProfile.get()` reads the private profile.

Use Person fields when the source supplies their meaning. Use a stable
source-prefixed `additionalProperty.propertyID` and a source-labelled name
for claims such as a free-form company or location from a public profile.
Report service principals as account associations with their principal type.
The shared Person service trims and lowercases typed email addresses, keeps each
distinct address once per list, and compares email facts regardless of list order
or singleton representation. The same rules apply when reading a saved profile.
Keep private values out of integration guidance and setup receipts.

## PII durability contract

Personal values are permitted only in these private local runtime stores. Real
PII is forbidden in source, fixtures, logs, telemetry, traces, prompts, issues and
generated evidence; tests use synthetic identities and evidence records only
counts, hashes, statuses and pass/fail outcomes. Profile routes, startup
registration, collector APIs and schemas are intentional product functionality,
not generic cleanup targets. Removing one requires updating the focused contract
tests and person-awareness owner review. Provenance, selective forgetting, source
opt-out, inspection and exact-target reset are part of the access and deletion
boundary.
