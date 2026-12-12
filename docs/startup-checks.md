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
    G --> H[Resolve request credentials and send turn]
    H -->|tool request| I[Start Python, matching LSP, docs or explicit inventory]
```

## Process and wait inventory

| Operation | Trigger and purpose | I/O and completion | What waits |
| --- | --- | --- | --- |
| CLI routing, settings, extensions | Determine command, project, extension flags, tools and registered providers | Local files, SQLite, plugin factories and hooks. Third-party code can introduce its own I/O. | Routing, model selection and editor setup |
| Session and prompt | Restore the selected session, directory, context, rules, skills, todos, images and draft | Local disk, cached GPU and F5 topics, bounded Git probes for the start folder. Completes when the prompt and editor are prepared. | Initial editor |
| Model catalogs | Resolve CLI override, saved model, scope or default using local data. An automatic selector or missing selected catalog can schedule a provider refresh. | Selected provider authentication and catalog endpoint. Reuse cached results, registry timeouts and provider-specific discovery. A later selection invalidates the pending startup choice. | First request for the affected selection. Print, RPC and ACP resolve their selected catalog during session construction. |
| Model connection | First request, or connection prewarm for a selected Codex WebSocket session | Only the requesting provider resolves a live key. Prewarm ends after connection setup or failure. | Model request |
| Profile and integration collectors | After readiness, reconcile configured person sources and their declared dependencies. Explicit integration setup, status and refresh retain their live behavior. | Collector subprocesses or network. Concurrent independent sources, five-minute freshness, per-collector deadlines and cancellation. Coordinator stops when its last session detaches. | Explicit refresh |
| Machine and GPU | Explicit machine-profile refresh | OS tools and platform inventory, with cached GPU metadata available on later prompt builds. | Machine refresh |
| Python | First Python call in its working directory | Check interpreter or external gateway; start kernel and load prelude as required. A missing runtime exposes Bash for a separate call. Explicit SDK warmup remains available. | Python operation |
| Language servers | First LSP request or enabled edit/write diagnostics | Start applicable servers for the file or requested operation. Explicit workspace diagnostics can use multiple servers. | LSP request or configured diagnostics |
| F5 context and documentation | Restore context locally. Validate the selected interactive target after readiness. Read the documentation index on a federated docs lookup. | Selected tenant only. Validation/UI updates respect activation generation. A root-index read supplies the cache from the same response. | Explicit status or documentation lookup |
| Maintenance | After readiness, check enabled version notices, refresh stale marketplaces, then compare versions once or upgrade outdated installations. Scan an enabled memory queue for eligible work. | Network, Git or SQLite as applicable. Empty queues skip credential resolution. Unstarted extraction claims are released when credentials are unavailable. | Explicit maintenance commands and claimed memory jobs |
| Herdr | Attached pane and installed input callback | Reporter negotiates over the pane socket, reports lifecycle and session identity, and stops on disposal. | Reporter handshake and acknowledgements |

## Replaying a launch

Run the following in a native development environment with the exact executable under test. Each pair uses an empty workspace and disposable profile, a local streaming model, an unselected Google Cloud collector and an HTTP proxy that records destination hostnames. The delay applies only if the collector executes. Each launch types three characters before the first frame, then seven more and submits the complete draft. Results include the first rendered draft, post-paint latency, first local request, first response, observed executable names and proxy destinations. Timing starts with process creation. Inspect the profiler marks separately for individual startup waits.

```sh
python3 scripts/bench_startup.py /absolute/path/to/xcsh
```

The existing replay budget is 250 ms from a post-paint key to its frame and a 150 ms median first-editable-frame allowance across five matched launches. The paired result and the absolute process-to-frame time are reported separately. [Original acceptance criteria](https://github.com/f5-sales-demo/marketplace/issues/1993)
