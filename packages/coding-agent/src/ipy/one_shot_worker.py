"""Execute one xcsh tool call using a single isolated CPython process."""

# ruff: noqa: INP001
# pylint: disable=exec-used,eval-used,broad-exception-caught
# This standalone worker executes cells and reports all cell-level failures.

import ast
import codeop
import io
import json
import os
import sys
import traceback

# Keep a private copy of the framing stream. Cell output normally uses both fds.
output = os.fdopen(os.dup(1), "wb", buffering=0)
os.dup2(1, 2)
requests = sys.stdin.buffer
sys.stdin = io.StringIO()
marker = requests.readline().strip()
scope = {"__name__": "__main__"}
compiler = codeop.Compile()

for request in requests:
    exit_code = 0
    try:
        source = json.loads(request)
        tree = ast.parse(source, "<xcsh cell>")
        last = tree.body[-1] if tree.body else None
        if isinstance(last, ast.Expr):
            tree.body.pop()
        # The tool call explicitly supplies the Python source to execute.
        exec(compiler(tree, "<xcsh cell>", "exec"), scope)  # noqa: S102
        if isinstance(last, ast.Expr):
            expression = ast.Expression(last.value)
            # Compile also accepts an AST and preserves __future__ flags.
            compiled = compiler(expression, "<xcsh cell>", "eval")  # type: ignore[arg-type]
            result = eval(compiled, scope)  # noqa: S307
            if result is not None:
                sys.displayhook(result)
    except BaseException:
        traceback.print_exc()
        exit_code = 1
    finally:
        sys.stdout.flush()
        sys.stderr.flush()
        output.write(b"\x1e" + marker + bytes([48 + exit_code]))
    if exit_code:
        break
