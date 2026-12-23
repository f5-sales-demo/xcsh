Searches files using powerful regex matching.

<instruction>
- Supports full regex syntax (e.g., `log.*Error`, `function\\s+\\w+`); literal braces need escaping (`interface\\{\\}` for `interface{}` in Go)
- `path` may be a file, directory, glob path, or comma-separated path list.
- For a scoped search, pass the named file or directory directly in `path`, including paths with spaces. Use `glob` for additional filtering within that scope.
- Preserve the exact spelling of matching filenames from the results when reporting paths.
- Filter files with `glob` (e.g., `*.js`, `**/*.tsx`) or `type` (e.g., `js`, `py`, `rust`)
- Respects `.gitignore` by default; set `gitignore: false` to include ignored files
- For cross-line patterns like `struct \\{[\\s\\S]*?field`, set `multiline: true` if needed
- If the pattern contains a literal `\n`, multiline defaults to true
</instruction>

<output>
{{#if IS_HASHLINE_MODE}}
- Text output is CID prefixed: `LINE#ID:content`
{{else}}
{{#if IS_LINE_NUMBER_MODE}}
- Text output is line-number-prefixed
{{/if}}
{{/if}}
{{#if IS_CHUNK_MODE}}
- Text output is chunk-path-prefixed: `path:selector>LINE|content`
{{/if}}
</output>

<critical>
- Use Grep for content searches by default. Use Bash when the operator asks to run `grep` or `rg`, or specifically requests Bash.
- If the search is open-ended, requiring multiple rounds, you **MUST** use Task tool with explore subagent instead.
</critical>
