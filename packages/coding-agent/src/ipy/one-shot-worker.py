"""Execute one xcsh tool call using a single isolated CPython process."""

import ast
import codeop
import json
import os
import sys
import traceback

# Keep a private copy of the framing stream. Cell output normally uses both fds.
output = os.fdopen(os.dup(1), "wb", buffering=0)
os.dup2(1, 2)
requests = sys.stdin.buffer
sys.stdin = open(os.devnull, encoding="utf-8")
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
        exec(compiler(tree, "<xcsh cell>", "exec"), scope)
        if isinstance(last, ast.Expr):
            result = eval(compiler(ast.Expression(last.value), "<xcsh cell>", "eval"), scope)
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
