---
name: release
description: Release a new version of the approved-contributors action, and prepare the PRs rolling it out to bytecodealliance/contributor-permissions and bytecodealliance/wasmtime.
disable-model-invocation: true
argument-hint: "[version, e.g. v0.7 or v0.7-alpha1]"
---

# Releasing approved-contributors

Pat signs commits and tags with a security key, so every `git commit`,
`git tag`, and `git push` needs them at the keyboard. Before each push, tag,
release, or PR, show exactly what will happen and wait for a yes. Commit
messages and PR bodies get no AI attribution lines.

## 1. Prepare the release

In `~/src/approved-contributors`:

1. `git fetch origin --tags`. Be on `main`, clean, and equal to `origin/main`
   (except the untracked `.claude/`). If not, stop and ask.
2. `npm test` must pass.
3. Pick the version. Tags are `vMAJOR.MINOR` (`v0.6`), with
   `vX.Y-alphaN` pre-releases for trying changes on a test repo first. If
   no version was given, propose the next minor from `git tag -l 'v*'`.
   Ask whether a pre-release is wanted when the change touches events,
   tokens, or permissions.
4. Draft release notes from `git log <last tag>..HEAD`, in the style of
   earlier releases (`gh release view v0.6`): a `Changes from vX.Y:` line,
   then a short plain description per change. Call out anything rollout
   needs: new inputs, new workflow events, new token/app permissions, new
   workflow files. Show the draft for editing.

## 2. Tag and release

After approval:

```sh
git tag -s vX.Y -m vX.Y
git push origin vX.Y
gh release create vX.Y --verify-tag --title vX.Y --notes-file <notes>   # add --prerelease for alphas
```

Write the notes file under `.claude/tmp/`. Record the tagged commit SHA
(`git rev-parse vX.Y^{commit}`) for checking the lockfile later.

## 3. Roll out to contributor-permissions (private)

Only needed when the release changes what runs there, e.g. the triage
workflow (`examples/triage.yml`). If nothing applies, say so and skip.

In `~/src/contributor-permissions` (remote `origin` is the bytecodealliance
repo; branch directly on it, no fork):

1. `git fetch origin`, then
   `git worktree add ../contributor-permissions.worktrees/approved-contributors-vX_Y -b approved-contributors-vX_Y origin/main`.
2. Create or update `.github/workflows/approved-contributors-triage.yml`
   from `examples/triage.yml` at the tag, pinned to `@vX.Y`. Only the
   `introduction-*` messages belong here, in wasmtime's voice rather than the
   example's placeholders; `message` and `blocked-message` belong only in
   wasmtime. `introduction-prefix`, `permissions-repo`, and the list paths
   must match wasmtime's workflow.
3. Commit (`approved-contributors vX.Y triage workflow`), and after approval
   push and open the PR:
   `gh pr create -R bytecodealliance/contributor-permissions --head approved-contributors-vX_Y --title "approved-contributors vX.Y" --body-file <body>`.

## 4. Roll out to wasmtime

In `~/src/wasmtime`, PRs come from Pat's fork (remote `pchickey`):

1. `git fetch origin`, then
   `git worktree add ../wasmtime.worktrees/approved_contributors_vX_Y -b approved_contributors_vX_Y origin/main`.
2. In `.github/workflows/approved-contributors.yml`, bump
   `bytecodealliance/approved-contributors@vX.Y`, and apply whatever the
   release notes require (new `on:` events, the job `if:`, new inputs). Use
   `examples/approved-contributors.yml` at the tag as the reference, but
   keep wasmtime's own messages and its `github.repository ==` guard.
3. Run `gh actions-lock` in the worktree to regenerate
   `.github/workflows/actions.lock` (never edit it by hand), then
   `gh actions-lock --verify`. Check the lock's `commit:` for the action is
   `sha1-<tagged SHA>`.
4. Commit (`approved-contributors vX.Y`), and after approval:
   `git push pchickey approved_contributors_vX_Y` and
   `gh pr create -R bytecodealliance/wasmtime --head pchickey:approved_contributors_vX_Y --title "approved-contributors vX.Y" --body-file <body>`.
   The body is the release notes in a sentence or two, plus any setup a
   maintainer must do first.

## 5. Ordering and setup to flag

Tell Pat, in the final summary, anything that must happen outside these
PRs, and the order to merge in. For example:

- New app permissions or repository access for `ba-approved-contributors`
  (an org owner grants these; `examples/triage.yml` needs issues access on
  contributor-permissions and the protected repos).
- New variables or secrets (`APPROVED_CONTRIBUTORS_APP_ID`,
  `APPROVED_CONTRIBUTORS_APP_KEY`) in a repo that didn't have them.
- When both repos change, merge contributor-permissions first, so triage
  issues opened by the new wasmtime workflow can be acted on.

Finish with the release URL, PR URLs, and worktree paths, so Pat can clean
up the worktrees after merging.
