Run shell commands such as git, bun, cargo, or Python.

<instruction>
- You **MUST** use `cwd` parameter to set working directory instead of `cd dir && …`
- Every call uses the session directory or `cwd`; `cd` affects only that call.
- Always provide a short `description` of the command; it appears during execution.
- Prefer `env: { NAME: "…" }` for multiline, quote-heavy, or untrusted values instead of inlining them into shell syntax; reference them from the command as `$NAME`
- Quote variable expansions like `"$NAME"` to preserve exact content and avoid shell parsing bugs
- PTY mode is opt-in: set `pty: true` only when command expects a real terminal (for example `sudo`, `ssh` where you need input from the user); default is `false`
- You **MUST** use `;` only when later commands should run regardless of earlier failures
- For a documented nonzero result that counts as completion, set `expected_exit_codes`. For `diff`, use
  `[1]` when differences are valid. A command list reports its final status, so check each comparison
  separately when earlier errors matter.
- For SSH commands, quote literal shell arguments such as `"==="` for the remote shell.
- Call the Read tool to open a file. Bash `read` consumes standard input into shell variables.
- Whole-word internal URLs are auto-resolved to filesystem paths before execution
  - Set `expand_urls: false` when a whole-word internal URL must reach the command literally; command text is then left byte-for-byte unchanged
  - `python skill://my-skill/scripts/init.py` runs the script from the skill directory
  - `skill://<name>/<relative-path>` resolves within the skill's base directory
  - The default is `expand_urls: true`
{{#if asyncEnabled}}
- Use `async: true` for long-running commands when you don't need immediate output; the call returns a background job ID and the result is delivered automatically as a follow-up.
{{/if}}
{{#if autoBackgroundEnabled}}
- Long-running non-PTY bash commands may auto-background after about {{autoBackgroundThresholdSeconds}}s and continue as background jobs automatically.
{{/if}}
{{#if asyncEnabled}}
{{else}}
{{#if autoBackgroundEnabled}}
- Auto-backgrounded jobs use the same background-job pipeline as explicit async execution.
{{/if}}
{{/if}}
{{#if asyncEnabled}}
- Use `read jobs://` to inspect all background jobs and `read jobs://<job-id>` for detailed status/output when needed.
- When you need to wait for async results before continuing, call `poll` — it blocks until jobs complete. Do NOT poll `read jobs://` in a loop or yield and hope for delivery.
{{else}}
{{#if autoBackgroundEnabled}}
- If a command auto-backgrounds, use `read jobs://` to inspect jobs and `poll` when you need to wait for completion instead of polling in a loop.
{{/if}}
{{/if}}
</instruction>

<output>
Returns the output, and an exit code from command execution.
- If output truncated, full output can be retrieved from `artifact://<id>`, linked in metadata
- Exit codes shown on non-zero exit
</output>

<critical>
For ordinary file operations use specialized tools. Use Bash for an explicitly requested shell operation or CLI command such as `rg`, `ssh`, `aws`, or `sf`. Report its output and exit status.

- Use `read` for files and directories, `write` to create files, and `edit` to replace text. Include a path in every batched edit.
<!-- Keep these entries conditional on the file tools available in the session. -->
{{#if hasGrep}}
- Use `grep` for text search and its `post` parameter for lines after a match.
{{/if}}
{{#if hasFind}}
- Use `find` for file discovery, such as `find(pattern="dir/**/*.ts")`.
{{/if}}
{{#if hasAstGrep}}
- Use `ast_grep` for structural code search.
{{/if}}
{{#if hasAstEdit}}
- Use `ast_edit` for structural rewrites.
{{/if}}
- Use the `head` and `tail` parameters to limit output. Stdout and stderr are already merged.
</critical>

{{#if asyncEnabled}}
Set `yield_time_ms` when a command should run in a resumable terminal, including commands that expect further input. Use `write_stdin` with the returned `session_id` to send input or read new output and the final exit status. Use an empty input string for a read. Use `async: true` for a background command that needs no further input.
{{/if}}
