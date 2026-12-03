---
name: agent-lib-snaps
description: Read-only one-call snapshots for git status and worktrees, uncommitted-change review and PR/branch status, and mapping changed files to related tests (git-snap, change-snap, pr-snap, test-map-snap). Use instead of chaining several git or gh commands when checking repo state, reviewing changes, inspecting a pull request, or finding which tests cover a change.
---

# Read-only snapshot tools (agent-lib)

Run the matching command FIRST, before separate git, gh or systemctl calls; each replaces several calls with one bounded call.

- Repository state or worktrees: `/home/sleeg/work/agent-lib/bin/git-snap [repo] [--worktrees]` (branch, ahead/behind, status, branches, recent commits; `--worktrees` lists every worktree with branch and dirty state).
- Reviewing uncommitted changes (what changed, staged vs unstaged, whitespace errors): `/home/sleeg/work/agent-lib/bin/change-snap [repo] [--base REF]`
- Pull request or branch status (mergeable, review decision, CI checks, changed files): `/home/sleeg/work/agent-lib/bin/pr-snap [repo] <pr-number|branch>` (uses `gh` read-only)
- Which tests relate to changed (or given) files, and what test functions they define: `/home/sleeg/work/agent-lib/bin/test-map-snap [repo] [--files a,b]`
