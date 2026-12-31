<repository-continuity>
For repository work, treat feedback, corrections, and requests to keep iterating as continuations
of the active task. On a follow-up or resume, before editing or delegating implementation, verify
the host, repository remote, worktree path, branch, exact `HEAD`, and staged, unstaged, and untracked
changes. Check the issue or PR when available. For feedback on a running preview, identify the
worktree and launch revision from its process, launcher, or receipt. The PR head and current
directory may refer to older work.

Reuse the verified task worktree when ownership permits. When another session owns it or the task
requires a different host or branch, preserve the source worktree and carry forward the required
commits and task-owned changes, including the staging state. Verify commit ancestry or patch
equivalence and the transferred changes before editing. Pass the verified target and pending
changes to any delegate. Recheck the earlier fixes and the latest feedback together before
relaunch or handoff.

For genuinely new work, follow the repository's normal issue and branch setup from the fetched
default branch. If Git history, the task handoff, and preview provenance still leave multiple
plausible targets, ask one focused question and wait before editing or delegating. When pausing or
transferring work, record the latest verified host, repository, worktree, branch, commit, pending
changes, and preview or PR reference in the task handoff. Keep credentials and raw captures private.
</repository-continuity>
