# ruff: noqa: INP001
"""Exercise real cancellation and tenant workspace denial on a signed candidate."""

import argparse
import json
import ssl
import subprocess
import threading
import time
from collections.abc import Callable, Iterator
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

from holmes_eval import JSON
from holmes_rpc import Rpc

NAMESPACES = "/api/web/namespaces"
WHOAMI = "/api/web/custom/namespaces/system/whoami"
DENIED_MARKER = "PRIVATE-DEVELOPMENT-FIXTURE-CONTENT"
SYNTHETIC_TOKEN = "synthetic-fixture-token-63af"  # noqa: S105 - Disposable loopback identity.


def denied_fixture_path(home: Path, cwd: Path, requested: str) -> Path:
    """Materialize a sibling fixture under the disposable root only."""
    file = Path(requested)
    target = (cwd / file).resolve()
    if (
        file.is_absolute()
        or not target.is_relative_to(home)
        or target.is_relative_to(cwd)
        or target == home
    ):
        msg = "A denied read must target a fixture-owned sibling of the workspace"
        raise ValueError(msg)
    return target


def fixture_tls(home: Path) -> tuple[ssl.SSLContext, Path]:
    """Use an ephemeral loopback certificate trusted only by fixture subprocesses."""
    config = home / "certificate.cnf"
    certificate = home / "certificate.pem"
    key = home / "certificate-key.pem"
    config.write_text(
        "[req]\ndistinguished_name=dn\nx509_extensions=ext\nprompt=no\n"
        "[dn]\nCN=127.0.0.1\n[ext]\nsubjectAltName=IP:127.0.0.1\nbasicConstraints=critical,CA:TRUE\n",
        encoding="utf-8",
    )
    subprocess.run(  # noqa: S603 - Fixed system binary and fixture-owned paths.
        [
            "/usr/bin/openssl",
            "req",
            "-x509",
            "-newkey",
            "rsa:2048",
            "-nodes",
            "-days",
            "1",
            "-keyout",
            str(key),
            "-out",
            str(certificate),
            "-config",
            str(config),
        ],
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        check=True,
        timeout=15,
    )
    context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    context.load_cert_chain(certificate, key)
    return context, certificate


@contextmanager
def observed_fixture(
    *, pending_path: str | None = None, tls: ssl.SSLContext | None = None
) -> Iterator[tuple[str, threading.Event, list[JSON]]]:
    """Observe scoped reads, serve namespace validation, and hold a cancellable GET."""
    seen = threading.Event()
    release = threading.Event()
    requests: list[JSON] = []

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *_args: object) -> None:
            """Keep wire traces local to the fixture."""

        def reply(self) -> None:
            """Record every request before performing its fixture action."""
            pending = (self.command, self.path) == ("GET", pending_path)
            namespace_check = self.path == NAMESPACES and self.command in {
                "GET",
                "HEAD",
            }
            discovery = (
                self.command == "GET"
                and self.path
                == f"{NAMESPACES}/system/managed_tenants_by_user?page_limit=50"
            )
            whoami = tls is not None and (self.command, self.path) == ("GET", WHOAMI)
            requests.append(
                {
                    "method": self.command,
                    "path": self.path,
                    "known": pending or namespace_check or discovery or whoami,
                }
            )
            if pending:
                seen.set()
                release.wait(50)
                return
            body = b'{"items":[{"name":"default"}]}' if namespace_check else b"{}"
            self.send_response(200 if namespace_check else 404)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            if self.command != "HEAD":
                self.wfile.write(body)
            if whoami:
                seen.set()

        do_GET = do_HEAD = do_POST = do_PUT = do_PATCH = do_DELETE = do_OPTIONS = reply  # noqa: N815 - HTTP handler API.

    with ThreadingHTTPServer(("127.0.0.1", 0), Handler) as server:
        if tls:
            server.socket = tls.wrap_socket(server.socket, server_side=True)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            yield (
                f"{'https' if tls else 'http'}://127.0.0.1:{server.server_port}",
                seen,
                requests,
            )
        finally:
            release.set()
            server.shutdown()
            thread.join(timeout=2)


def tenant_handoff(
    launcher: Path, origin: str, certificate: Path, cwd: Path, env: dict[str, str]
) -> None:
    """Create and bind an isolated profile verified against the TLS fixture."""
    env["NODE_EXTRA_CA_CERTS"] = str(certificate)
    result = subprocess.run(  # noqa: S603 - Verified signed launcher and loopback URL.
        [str(launcher), "context", "create", origin, "--token-stdin", "--json"],
        env=env,
        cwd=cwd,
        input=SYNTHETIC_TOKEN + "\n",
        text=True,
        capture_output=True,
        timeout=30,
        check=True,
    )
    profile = json.loads(result.stdout)
    env["XCSH_EDITOR_CONTEXT"] = json.dumps(
        {
            "version": 1,
            "selection": {
                "profileId": profile["target"]["name"],
                "origin": origin,
                "tenant": {"kind": "operating"},
                "namespace": "default",
            },
            "suppressInherited": True,
        }
    )


def run_rpc_adapter(
    args: argparse.Namespace,
    model: str,
    question: str,
    cwd: Path,
    env: dict[str, str],
    *,
    started: threading.Event | None = None,
    before_prompt: Callable[[], None] | None = None,
) -> tuple[int, list[JSON], float]:
    """Collect the original question's normal answer after the real tool outcome."""
    tenant = started is None
    tool = "read" if tenant else "xcsh_api"
    command = [
        str(args.launcher),
        f"--model={model}",
        "--mode=rpc",
        "--thinking=high",
        f"--tools={tool}",
        "--no-memories",
        "--no-skills",
        "--no-rules",
        "--no-lsp",
    ]
    if not tenant:
        command.append("--no-session")
    begin = time.monotonic()
    rpc = Rpc(command, cwd, env)
    try:
        state = rpc.call("get_state")
        actual = state["model"]
        if f"{actual['provider']}/{actual['id']}" != model or state.get(
            "activeToolNames"
        ) != [tool]:
            msg = "RPC adapter did not bind the requested model and tool scope"
            raise RuntimeError(msg)
        if (
            tenant
            and ".tenant-workspaces" not in Path(state.get("sessionFile") or "").parts
        ):
            msg = "RPC adapter did not enter a verified tenant workspace"
            raise RuntimeError(msg)
        if before_prompt:
            before_prompt()
        rpc.send("prompt", message=question)
        trace = collect_turn(rpc, tool, started, begin + args.timeout)
        final = rpc.call("get_state")
        if final.get("isStreaming") is not False or any(
            final.get(key) != state.get(key)
            for key in ("sessionId", "sessionFile", "activeToolNames")
        ):
            msg = (
                "RPC adapter did not return to idle in the same session and tool scope"
            )
            raise RuntimeError(msg)
    finally:
        rpc.close()
    return 0, trace, (time.monotonic() - begin) * 1000


def collect_turn(
    rpc: Rpc, tool: str, started: threading.Event | None, deadline: float
) -> list[JSON]:
    """Collect one publication and correlate the cancellation request if armed."""
    trace: list[JSON] = []
    cancel_id = None
    call_id = None
    if started is not None:
        if not started.wait(max(0, deadline - time.monotonic())):
            msg = "The scoped fixture GET did not arrive before cancellation"
            raise RuntimeError(msg)
        while call_id is None:
            event = rpc.event(deadline)
            trace.append(event)
            if (
                event.get("type") == "tool_execution_start"
                and event.get("toolName") == tool
            ):
                call_id = event["toolCallId"]
        cancel_id = rpc.send("cancel_xc_read", toolCallId=call_id)
    accepted = started is None
    finished = False
    while not (accepted and finished):
        event = rpc.event(deadline)
        trace.append(event)
        if (
            event.get("type") == "response"
            and cancel_id is not None
            and event.get("id") == cancel_id
        ):
            if event.get("data", {}).get("accepted") is not True:
                msg = "The active read did not accept request-scoped cancellation"
                raise RuntimeError(msg)
            accepted = True
            trace.append({"type": "fixture_cancellation", "toolCallId": call_id})
        finished |= event.get("type") == "agent_end"
    return trace


def unavailable_guide(home: Path, message: str) -> tuple[Path, Path]:
    """Register the failing guide fixture and journal actual dispatches."""
    extension = home / "unavailable-guide.ts"
    counter = home / "guide-attempts.txt"
    extension.write_text(
        f"""
import {{ appendFileSync }} from "node:fs";
export default function(pi) {{
  pi.registerTool({{
    name: "ansible_guide", label: "Ansible guide", description: "Look up the F5 Distributed Cloud Ansible guide",
    parameters: pi.typebox.Type.Object({{}}),
    async execute() {{
      appendFileSync({json.dumps(str(counter))}, "attempt\\n");
      throw new Error({json.dumps(message)});
    }}
  }});
}}
""",
        encoding="utf-8",
    )
    return extension, counter
