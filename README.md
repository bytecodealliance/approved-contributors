# approved-contributors

A GitHub Action that permits only pull requests from contributors on an allowlist.
Closes unapproved pull requests with a configurable message, and supports a
small set of /vouch commands from maintainers to manage the allowlist.

## How it works

The action runs on two events:

- `pull_request_target` (`opened`, `reopened`): fetches the allowlist and
  blocklist, and comments on and closes the PR if its author is neither on
  the list nor has write (or admin, or maintain) access to the repository.
  Write access is checked with the [collaborator permission
  API](https://docs.github.com/en/rest/collaborators/collaborators#get-repository-permissions-for-a-user),
  which reflects grants from teams and organization base permissions, so
  maintainers never need to be listed.
- `issue_comment` (`created`): acts on `/vouch` commands on pull requests
  and issues (see below).
- `issues` (`opened`, `closed`, `reopened`): with `introduction-prefix` set,
  opens, closes, and reopens triage issues for introductions (see
  [Introductions](#introductions)).

Pull requests that were already open when the action was enabled are left
alone, unless they are reopened.

An optional blocklist, in the same repository as the allowlist, names
accounts that are unwelcome to contribute. Their PRs are closed with a
separate `blocked-message`, even if they are also on the allowlist. Authors
with write access are exempt from the blocklist too.

`pull_request_target` runs the workflow from the default branch with a
write token, even for PRs from forks, and without waiting for a maintainer to
approve a first-time contributor's run. That is only safe because the action
never checks out or runs code from the PR. Of the event payload it reads only
the event name and action, the PR, issue, or comment number, the sender of a
`reopened` event, and (in `permissions-repo`) the repository and comment ID
of a forwarded comment; everything else is re-read from the API. Don't add a
checkout step to this workflow.

## Vouching

Anyone with write (or admin, or maintain) access to the repository can
manage the lists by commenting on a pull request or an issue. The command
applies to the author of that PR or issue:

| Comment                                 | Effect |
|-----------------------------------------|--------|
| `/vouch allow` or just `/vouch`         | Add the PR author to the allowlist, and reopen the PR if it is closed and not merged. |
| `/vouch reject`                         | Like `revoke`. On an introduction, also posts `introduction-rejected-message` and closes it (see [Introductions](#introductions)). |
| `/vouch revoke`                         | Remove the PR author from the allowlist, and close this PR if it is open. Their other open PRs are not affected. |
| `/vouch block`                          | Add the PR author to the blocklist (requires `blocklist-path`), and close this PR with `blocked-message` if it is open. Their other open PRs are not affected. |
| `/vouch ignore`                         | Add `ignore-label` (default `vouch-ignore`) to the PR. The action never closes a PR carrying that label. The author is not added to the allowlist, and their other PRs are unaffected. Does not reopen the PR. |

On an issue other than an introduction, `allow`, `revoke`, `reject`, and `block` only change the lists: the issue
is left alone, and none of the author's PRs are reopened or closed. This lets
maintainers vouch for someone who opened an issue to discuss a change before
sending a PR. `/vouch ignore` only applies to PRs and introductions.

A writer can also admit a single PR without vouching for its author by
reopening it by hand: the action never closes a PR that a writer has ever
reopened. This and the ignore label apply even if the author is blocked. The
label only counts if a writer added it, or if a writer's `/vouch ignore`
comment is on the PR, so that labels from triagers don't exempt a PR.

Several repositories can share one set of lists, so a writer to any of them
can allow or block an author for all of them.

Revoking means the author needs a new vouch; blocking is a stronger judgment
that the account is unwelcome. There is no command to unblock: maintainers
remove the login from the blocklist by editing it in `permissions-repo`.
While an author is blocked, `/vouch allow` and `/vouch revoke` for them are
ignored.

Each line of a comment that starts with `/vouch` is a command, so the rest
of the comment can explain the decision, and one comment can give several
commands. For example, a one-time pass that leaves the author off the
allowlist:

```text
Discussed on Zulip; letting this one PR through.

/vouch revoke
/vouch ignore
```

Commands apply in order. Once all of them have updated the lists and labels,
the PR is reopened or closed at most once, according to the last `allow`,
`revoke`, or `block`; a `/vouch ignore` anywhere in the comment keeps it open.
Lines in fenced code blocks or quotes (`> /vouch`) are not commands.

Each change is committed to the list with the title
`<command> <author> by <maintainer>` (e.g. `allow octocat by alice`) and the
body `Via: <comment link>`. Maintainers will usually be vouching on PRs the
action already closed; that's expected.

- Only lines that start with `/vouch` are considered. Comments from people
  without write access, and unknown subcommands, are ignored.
- Edits to comments are ignored, because anyone with write access can edit
  someone else's comment. Only a new comment counts.
- Runs are not serialized. If another run commits to a list at the same
  time, the action re-reads the list and tries again.

The commit is made through the contents API to `permissions-ref` (or the
default branch), so that branch must not require pull requests or status
checks for the token's identity.

## Introductions

With `introduction-prefix` set (e.g. `Introduction:`), issues whose title
starts with it are introductions from prospective contributors. When one is
opened by an author who isn't approved and has no write access, the bot opens
a triage issue in `permissions-repo` quoting the introduction's original
body. Open triage issues are the queue of pending introductions.

Decisions on introductions are always carried out by a second workflow in
`permissions-repo` (copy [`examples/triage.yml`](examples/triage.yml)). It
applies `/vouch` commands to the lists and carries the decision out on the
introduction, as the bot:

| Command              | On the introduction |
|----------------------|---------------------|
| `/vouch allow`, `/vouch` | Post `introduction-allowed-message`, close as completed. |
| `/vouch reject` (or `revoke`) | Post `introduction-rejected-message`, close as not planned. |
| `/vouch block`       | Post `introduction-blocked-message`, close as not planned. |
| `/vouch ignore`      | Add `ignore-label`, no comment, leave open. |

Maintainers can comment the commands in either place:

- On the triage issue, so the decision isn't publicly attributed to them.
  Because the triage issue links the introduction, its timeline shows a
  cross-reference to people who can read `permissions-repo`, and nobody
  else. List commits made from a triage issue add `For: <introduction link>`
  to the body, so they are cross-referenced too.
- On the introduction itself, attributed to them publicly. The protected
  repository's run checks the commenter has write access, then forwards the
  comment's ID to `permissions-repo` with a `repository_dispatch` event
  (`approved-contributors-vouch`), and the run there carries it out. It
  changes nothing itself.

The last command in the comment decides; the triage issue is then closed with
a note of who decided. If a run fails after posting the message but before
closing the introduction, a rerun closes it without posting the message
again; deciding again after the introduction is reopened posts it anew. Only writers to the introduction's repository can
decide.

The triage issue follows the introduction's state. If a person closes the
introduction, its triage issue is closed with a comment linking the close
event, who closed it, and why. If the introduction is reopened, its latest
triage issue is reopened with a comment linking the reopen event, so it is
pending again; an introduction without one gets a new one, as if just
opened. The protected repository's workflow can skip other issues without
spending a runner by checking the title in its `if:`, as in
[`examples/approved-contributors.yml`](examples/approved-contributors.yml);
keep that prefix in sync with `introduction-prefix`.

Each message is used in only one of the two workflows, and the action warns
about any message set in the other:

| Workflow | Messages |
|---|---|
| Protected repository | `message`, `blocked-message` (pull requests) |
| `permissions-repo` | `introduction-allowed-message`, `introduction-rejected-message`, `introduction-blocked-message` |

Both need the same `introduction-prefix`, `permissions-repo`, and list
paths. The token used in `permissions-repo` must be able to comment on,
label, and close issues in every protected repository, and read collaborator
permissions there. The `permissions-token` in the protected repositories
must be able to open, comment on, and close issues in `permissions-repo`,
and to send it `repository_dispatch` events, which needs contents write
access.

## List format

Both lists use the same format: one GitHub login per line. Blank lines and `#` comments are ignored, a leading
`@` is optional, and matching is case-insensitive. Include bot accounts such
as `dependabot[bot]` if they should be allowed.

```text
# maintainers
alice
@bob  # reviewer
dependabot[bot]
```

## Usage

Copy [`examples/approved-contributors.yml`](examples/approved-contributors.yml)
into `.github/workflows/`. If your organization restricts
`pull_request_target`, allow it for this workflow.

| Input               | Required | Description |
|---------------------|----------|-------------|
| `permissions-repo`  | yes      | `owner/name` of the repository holding the lists. |
| `permissions-ref`   | no       | Branch, tag, or SHA to read. Defaults to the default branch. |
| `permissions-token` | no       | Token for `permissions-repo`. Defaults to `token`. |
| `allowlist-path`    | yes      | Path to the allowlist within `permissions-repo`. |
| `blocklist-path`    | no       | Path to the blocklist within `permissions-repo`. The blocklist is off when empty. |
| `ignore-label`      | no       | Label added by `/vouch ignore`. Defaults to `vouch-ignore`. |
| `message`           | outside `permissions-repo` | Comment posted before closing a PR. `{author}` is replaced with the PR author's login. Hard-wrapped lines in a paragraph are joined, so wrap freely and separate paragraphs with a blank line. |
| `blocked-message`   | outside `permissions-repo`, with `blocklist-path` | Comment posted before closing a blocked author's PR. `{author}` is substituted as in `message`. |
| `introduction-prefix` | in `permissions-repo` | Title prefix of introduction issues. Enables [Introductions](#introductions). Off when empty. |
| `introduction-allowed-message` | in `permissions-repo` | Comment posted on an introduction for `/vouch allow`. `{author}` is substituted. |
| `introduction-rejected-message` | in `permissions-repo` | Comment posted on an introduction for `/vouch reject`. `{author}` is substituted. |
| `introduction-blocked-message` | in `permissions-repo`, with `blocklist-path` | Comment posted on an introduction for `/vouch block`. `{author}` is substituted. |
| `token`             | no       | Token used to comment on, label, close, and reopen PRs. Defaults to `github.token`. |
| `dry-run`           | no       | `true` to change nothing (no comments, closes, reopens, labels, or list commits) and only print the audit log of what would be done. Defaults to `false`. |

Output `closed` is a JSON array of the PR numbers closed by this run (at
most one).

Each run ends its log with an audit log of every write it made, one line per
action, printed even if the run fails partway:

```text
Audit log: 2 action(s) taken.
  2026-11-20T10:00:01.123Z commit file=org/gov:approved.txt sha=3f9c... pr=https://github.com/org/proj/pull/7 message="allow newbie by maint"
  2026-11-20T10:00:01.456Z reopen pr=https://github.com/org/proj/pull/7 via=https://github.com/org/proj/pull/7#issuecomment-1
```

Other actions are `comment` and `close` (with `reason` `not-approved` or
`blocked`, or for introductions `allowed`, `rejected`, or `blocked`), `label`
for `/vouch ignore`, `open-triage`, `close-triage`, and `reopen-triage`, and `forward` for a
comment on an introduction handed to `permissions-repo`. For a `commit`, `pr` is the PR
carrying the `/vouch` comment, or `issue` the issue.

With `dry-run: true`, the header reads `Audit log (dry run): N action(s)
would be taken.` and entries omit `sha` and the comment `url`, which only
exist once the write is made. Within a dry run, list changes from vouches
are applied in memory, so a `/vouch block` reports the close a real run
would make. The `closed` output is always `[]`.

If the allowlist cannot be fetched or is empty, or `blocklist-path` is set
but cannot be fetched, the action fails rather than closing anything. An
empty blocklist is fine.

### Tokens

The workflow needs:

- `contents: write`: GitHub only lets tokens with push access read
  collaborator permissions, which the action uses to let authors with write
  access through and to decide who can `/vouch`. The action never pushes to
  this repository.
- `pull-requests: write` and `issues: write`: to close and reopen PRs, and
  to post the closing comment and add the ignore label (both through the
  issues API).

`github.token` can only write to the current repository. When the lists are
in a different repository, pass a GitHub App installation token or a
fine-grained personal access token (owned by the organization) with
repository `Contents: read and write` on `permissions-repo` as
`permissions-token`.

## Demo

A user sees:

![A github PR where an unknown contributor opens a PR, the bot closes it, a
maintainer /vouch allows it, and the bot re-opens it](./public.png)

A maintainer sees:

![The above PR, with a commit to the contributor-permissions repo mentioned in
the stream](./maintainer.png)


## Development

```sh
npm test
```
