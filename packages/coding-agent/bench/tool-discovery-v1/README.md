# Tool discovery replay v1

`cases.json` defines eight development cases and four holdout cases. Each turn
allows one discovery call and, where specified, one execution call. The fixture
starts with discovery as the active capability. Activation exposes the
additional trusted tools to the model on continuation. The three-run cases use
fresh sessions for each repetition.

Run in an authorized Herdr pane on the managed MacBook with the configured
LiteLLM credentials inherited. Select the verified installed executable and pass
its version or build ID.

```sh
python3 packages/coding-agent/scripts/tool_discovery_herdr.py \
  --executable "$XCSH_EXECUTABLE" --build "$XCSH_BUILD" \
  --set development --evidence "$PRIVATE_RECEIPT"
```

Use `--baseline` for Homebrew 26.21.0 to grade the existing selection and
execution behavior while recording the absence of the structured result. Run
`--set holdout` after development acceptance. Freeze the holdout cases by
serializing them with sorted keys and compact separators. The SHA-256 before
implementation was
`daf8cd470efe986b7e4f7ed747fbedea1fec4291ae37b3ff3d22bc78a97a9b82`.

Use `--scoped-read CONTEXT NAMESPACE` for the separate live read. The harness
validates the saved scope before opening the ephemeral session. Its hook
permits one exact collection GET and returns only numeric and pagination
evidence to the model. The operator's active selections stay isolated from the
replay pane. Close the task panes and remove raw scratch after use.
