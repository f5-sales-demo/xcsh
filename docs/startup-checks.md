# Interactive startup checks

The terminal can display startup feedback before it accepts a submission. The editable-frame measurement below starts at process launch and ends when the terminal draws a draft typed during launch. The first-turn measurement starts at Enter.

## Before

At `270bda0b` the CLI launched discovery before it knew which session model it would restore.

```mermaid
flowchart TD
    A[Arguments and settings] --> B[Load extensions and local catalogs]
    B --> C[Refresh eligible provider catalogs]
    B --> D[Open or resume session]
    C --> E[Resolve model, scope and prompt]
    D --> E
    D --> F[Marketplace refresh and version comparison]
    D --> G[Context validation and live F5 docs index]
    E --> H[Python preflight and kernel warmup]
    E --> I[GPU and machine inventory, person collectors, LSP warmup]
    H --> J[Terminal, draft, hooks and input callback]
    J --> K[First submission]
    I --> K
```

## After

```mermaid
flowchart TD
    A[Arguments, settings and extension registration] --> B[Open session and resolve the local model selection]
    B --> C[Build prompt from local and cached inputs]
    C --> D[Render editor, restore draft and install submit callback]
    D --> E[Eligible selected provider catalog]
    D --> F[Selected context, configured profile sources and maintenance]
    D --> G[Accept submission]
    E -->|only for this selection| G
    G --> L[Answer recognized identity and environment questions locally]
    G --> H[Resolve request credentials and send other turns]
    H -->|tool request| I[Start Python, matching LSP, docs or explicit inventory]
```

## Process and wait inventory

| Operation | Trigger and purpose | I/O and completion | What waits |
| --- | --- | --- | --- |
| CLI routing, settings, extensions | Determine command, project, extension flags, tools and registered providers | Local files, SQLite, plugin factories and hooks. Third-party code can introduce its own I/O. | Routing, model selection and editor setup |
| Session and prompt | Restore the selected session, directory, context, rules, skills, todos, images and draft | Local disk, cached F5 topics, bounded Git probes for the start folder. Completes when the prompt and editor are prepared. | Initial editor |
| Model catalogs | Resolve CLI, resume, scope or default locally. Refresh the selected automatic or cold catalog. | Provider authentication and catalog endpoint, using existing caches and timeouts. Switching models invalidates the pending choice. | First request for the affected selection. Print, RPC and ACP resolve their selected catalog during session construction. |
| Model connection | First request, or connection prewarm for a selected Codex WebSocket session | Only the requesting provider resolves a live key. Prewarm ends after connection setup or failure. | Model request |
| Profile and integration collectors | After readiness, reconcile configured sources and dependencies. Explicit setup, status and refresh can collect live data. | Collector subprocesses or network. Concurrent independent sources, five-minute freshness, per-collector deadlines and cancellation. Coordinator stops when its last session detaches. | Explicit refresh |
| Machine and GPU | Explicit refresh, or background discovery when the system collector is configured | OS tools and platform inventory refresh the private computer profile. Foreground questions read the available snapshot and current runtime facts. | Explicit refresh |
| Python | First Python call in its working directory | Check interpreter or external gateway; start kernel and load prelude as required. A missing runtime exposes Bash for a separate call. Explicit SDK warmup remains available. | Python operation |
| Language servers | First LSP request or enabled edit/write diagnostics | Start applicable servers for the file or requested operation. Explicit workspace diagnostics can use multiple servers. | LSP request or configured diagnostics |
| F5 context and documentation | Restore context locally. Validate the selected interactive target after readiness. Read the documentation index on a federated docs lookup. | Selected tenant only. Validation/UI updates respect activation generation. A root-index read supplies the cache from the same response. | Explicit status or documentation lookup |
| Maintenance | After readiness, check enabled updates, refresh stale marketplaces and compare versions once. Scan enabled memory queues for eligible work. | Network, Git or SQLite as applicable. Empty queues skip credential resolution. Unstarted extraction claims are released when credentials are unavailable. | Explicit maintenance commands and claimed memory jobs |
| Herdr | Attached pane and installed input callback | Reporter negotiates over the pane socket, reports lifecycle and session identity, and stops on disposal. | Reporter handshake and acknowledgements |

## Interactive F5 login flow

The flowchart shows what the editor displays. Startup prepares F5 login guidance when the session needs it and skips the saved-profile
lookup when a profile is already applied. Each setup hint places its explanation above the
example command. Quiet startup omits the banner. For an unavailable saved selection or a missing environment
variable, the banner identifies the affected profile or variable. If the shared login-profile directory is unreadable, startup shows its path.

```mermaid
flowchart TD
    Launch([Fresh or restored session]) --> Logo[Show F5 logo and xcsh version]
    Logo --> Model{Model ready?}
    Model -->|No| Setup[Show provider or model setup]
    Setup -->|Ready| Applied
    Model -->|Yes| Applied{F5 login profile applied?}
    Applied -->|Yes| Prompt[Show tenant and namespace in the prompt]
    Applied -->|No| Restore{Unbound restore with no recovery needed?}
    Restore -->|Yes| Editor
    Restore -->|No| Lookup{Available saved choices?}
    Lookup -->|Unreadable login-profile directory| Recover[Show the directory path]
    Lookup -->|Only invalid profiles| Inspect[Identify profiles and offer /login]
    Lookup -->|Saved choices| Choices[Show table and /login]
    Lookup -->|No choices and credentials missing or incomplete| Wizard[Show /login wizard]
    Lookup -->|No choices and credentials complete| Env[Show credential source]
    Prompt --> Editor([Editor ready])
    Inspect --> Editor
    Recover --> Editor
    Choices --> Editor
    Wizard --> Editor
    Env --> Editor

    Editor -->|Submit /login| Picker[Open the F5 login profile picker]
    Editor -->|Type /login and a space| Complete[Suggest login actions and saved profiles]
    Picker -->|Select| Apply
    Complete -->|Submit a profile| Apply[Apply selected scope and retire startup guidance]
    Apply --> Refresh[Refresh tenant and namespace in the prompt]
    Refresh --> Validate{Credential validation result}
    Validate -->|Connected| Editor
    Validate -->|Failed for current selection| Action[Show reason and recovery action]
    Action --> Editor
```

An applied login profile validates in the background. Its result refreshes the prompt. Changing the selection while validation is in flight discards the previous selection's result.

## Replaying a launch

Run the following in a native development environment with the exact executable under test.

Each pair uses an empty workspace and disposable profile, a qualified loopback model family, a configured synthetic collector and a proxy that counts external destinations. The collector runs a fixture command with the selected delay.

Each launch probes for the first editable frame with three characters, then types seven more and submits the complete draft.

Results include the first rendered draft, post-paint latency, first local request, first response, observed executable names, proxy destination count, and the first request’s prompt, tool schema, and message sizes.
The loopback fixture reports synthetic profile marker matches and identity-classifier requests as counts. Timing starts with process creation. Inspect the profiler marks separately for individual startup waits.

```sh
python3 scripts/bench_startup.py /absolute/path/to/xcsh
```

The existing replay budget is 250 ms from a post-paint key to its frame and a 150 ms median first-editable-frame allowance across five matched launches. The paired result and the absolute process-to-frame time are reported separately. [Original acceptance criteria](https://github.com/f5-sales-demo/marketplace/issues/1993)
