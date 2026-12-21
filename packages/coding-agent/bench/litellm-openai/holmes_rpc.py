# ruff: noqa: INP001
"""Run isolated signed xcsh RPC sessions for benchmark fixtures."""

import json
import queue
import subprocess
import threading
import time
from contextlib import ExitStack
from pathlib import Path

from holmes_eval import JSON


class Rpc:
    """Keep one isolated RPC process alive for every turn in a fixture."""

    def __init__(self, command: list[str], cwd: Path, env: dict[str, str]) -> None:
        """Start the verified launcher and drain its events in the background."""
        self.resources = ExitStack()
        self.process = self.resources.enter_context(
            subprocess.Popen(  # noqa: S603 - Explicit verified signed launcher.
                command,
                cwd=cwd,
                env=env,
                stdin=subprocess.PIPE,
                stdout=subprocess.PIPE,
                stderr=subprocess.DEVNULL,
                text=True,
                bufsize=1,
            )
        )
        self.events: queue.Queue[JSON | None] = queue.Queue()
        self.next_id = 0
        self.reader = threading.Thread(target=self.read, daemon=True)
        self.reader.start()

    def read(self) -> None:
        """Read protocol rows without persisting the raw transcript."""
        try:
            if self.process.stdout:
                for line in self.process.stdout:
                    try:
                        event = json.loads(line)
                    except ValueError:
                        continue
                    if isinstance(event, dict):
                        self.events.put(event)
        finally:
            self.events.put(None)

    def send(self, kind: str, **fields: str) -> str:
        """Submit a correlated protocol command."""
        wire = self.process.stdin
        if wire is None:
            message = "RPC input is unavailable"
            raise RuntimeError(message)
        self.next_id += 1
        request_id = str(self.next_id)
        wire.write(json.dumps({"id": request_id, "type": kind, **fields}) + "\n")
        wire.flush()
        return request_id

    def event(self, end: float) -> JSON:
        """Read one event with a hard deadline."""
        try:
            event = self.events.get(timeout=max(0, end - time.monotonic()))
        except queue.Empty as error:
            message = "RPC fixture timed out"
            raise TimeoutError(message) from error
        if event is None:
            message = "RPC exited"
            raise RuntimeError(message)
        if event.get("type") == "response" and event.get("success") is False:
            message = "RPC command failed"
            raise RuntimeError(message)
        return event

    def call(self, kind: str) -> JSON:
        """Wait for the command's matching response."""
        request_id = self.send(kind)
        end = time.monotonic() + 30
        while True:
            event = self.event(end)
            if event.get("type") == "response" and event.get("id") == request_id:
                return event.get("data", {})

    def prompt(self, question: str) -> JSON:
        """Return the visible answer and the actual tool starts for one turn."""
        self.send("prompt", message=question)
        tools = []
        end = time.monotonic() + 90
        while True:
            event = self.event(end)
            if event.get("type") == "agent_end":
                break
            if event.get("type") == "tool_execution_start":
                tools.append(event["toolName"])
        answer = self.call("get_last_assistant_text").get("text", "")
        self.call("get_state")
        return {"answer": answer, "tools": tools}

    def close(self) -> None:
        """Stop the fixture process before releasing its temporary profile."""
        if self.process.poll() is None:
            self.process.terminate()
            try:
                self.process.wait(timeout=8)
            except subprocess.TimeoutExpired:
                self.process.kill()
                self.process.wait()
        self.reader.join(timeout=2)
        self.resources.close()
