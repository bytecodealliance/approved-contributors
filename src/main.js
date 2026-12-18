import { appendFileSync, readFileSync } from "node:fs";
import {
  appendLogin,
  contentsUrl,
  isApproved,
  nextLink,
  parseList,
  parsePair,
  parseVouch,
  removeLogin,
  renderMessage,
} from "./lib.js";

function input(name, { required = false } = {}) {
  const value = (process.env[`INPUT_${name.toUpperCase()}`] ?? "").trim();
  if (required && !value) throw new Error(`Input required and not supplied: ${name}`);
  return value;
}

function setOutput(name, value) {
  if (process.env.GITHUB_OUTPUT) {
    appendFileSync(process.env.GITHUB_OUTPUT, `${name}=${value}\n`);
  }
}

// Records a write the run made, for the audit log printed at exit.
function audit(ctx, action, details) {
  ctx.audit.push({ time: new Date().toISOString(), action, ...details });
}

function printAudit(ctx) {
  const entries = ctx.audit;
  console.log(
    ctx.dryRun
      ? `Audit log (dry run): ${entries.length} action(s) would be taken.`
      : `Audit log: ${entries.length} action(s) taken.`,
  );
  for (const { time, action, ...details } of entries) {
    const fields = Object.entries(details).map(([k, v]) => `${k}=${v}`);
    console.log(`  ${time} ${action} ${fields.join(" ")}`);
  }
}

const RETRIES = 5;
const RETRY_BASE_DELAY_MS = 100;

// Retries 5xx responses with exponential backoff; GitHub returns these
// transiently.
async function fetchWithRetry(url, init) {
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(url, init);
    if (res.status < 500 || attempt === RETRIES) return res;
    const delay = RETRY_BASE_DELAY_MS * 2 ** attempt;
    console.log(`${init.method} ${url} returned ${res.status}; retrying in ${delay}ms.`);
    await res.body?.cancel();
    await new Promise((r) => setTimeout(r, delay));
  }
}

async function github(token, url, { method = "GET", body, allow404 = false, allow409 = false } = {}) {
  const res = await fetchWithRetry(url, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "approved-contributors-action",
      ...(body ? { "Content-Type": "application/json" } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (allow404 && res.status === 404) return null;
  if (allow409 && res.status === 409) return res;
  if (!res.ok) {
    const detail = await res.text();
    throw new Error(`${method} ${url} failed: ${res.status} ${res.statusText}: ${detail}`);
  }
  return res;
}

async function paginate(token, url, opts) {
  const items = [];
  while (url) {
    const res = await github(token, url, opts);
    if (!res) return null;
    items.push(...(await res.json()));
    url = nextLink(res.headers.get("link"));
  }
  return items;
}

// Effective permission, including team, org base, and enterprise grants.
// 404 means the user has no access to the repository. Cached per login, as
// issue events can name the same actors many times.
async function hasWriteAccess(ctx, login) {
  if (!login) return false;
  const key = login.toLowerCase();
  if (!ctx.writers.has(key)) {
    const res = await github(
      ctx.token,
      `${ctx.repoUrl}/collaborators/${encodeURIComponent(login)}/permission`,
      { allow404: true },
    );
    const permission = res && (await res.json()).permission;
    ctx.writers.set(key, permission === "admin" || permission === "write");
  }
  return ctx.writers.get(key);
}

async function readList(ctx, path) {
  const res = await github(ctx.permsToken, contentsUrl(ctx.apiUrl, ctx.permsRepo, path, ctx.permsRef));
  const file = await res.json();
  const text = Buffer.from(file.content, "base64").toString("utf8");
  return { path, text, sha: file.sha, logins: parseList(text) };
}

function prUrl(ctx, number) {
  return `${ctx.serverUrl}/${ctx.repo}/pull/${number}`;
}

const LIST_WRITE_ATTEMPTS = 3;

// `edit` maps the list text to its new text, or null if no change is needed.
// Runs aren't serialized, so a conflicting commit (409) is retried on a fresh
// read. In dry-run, only the in-memory list changes. `on` names the PR or
// issue for the audit log.
async function updateList(ctx, list, edit, message, on) {
  for (let attempt = 1; ; attempt++) {
    const text = edit(list.text);
    if (text === null) return;
    if (!ctx.dryRun) {
      const res = await github(ctx.permsToken, contentsUrl(ctx.apiUrl, ctx.permsRepo, list.path), {
        method: "PUT",
        body: {
          message,
          content: Buffer.from(text).toString("base64"),
          sha: list.sha,
          ...(ctx.permsRef && { branch: ctx.permsRef }),
        },
        allow409: attempt < LIST_WRITE_ATTEMPTS,
      });
      if (res.status === 409) {
        console.log(`Conflict writing ${list.path}; re-reading it.`);
        Object.assign(list, await readList(ctx, list.path));
        continue;
      }
      list.sha = (await res.json()).content.sha;
    }
    list.text = text;
    list.logins = parseList(text);
    audit(ctx, "commit", {
      file: `${ctx.permsRepo}:${list.path}`,
      ...(!ctx.dryRun && { sha: list.sha }),
      ...on,
      message: JSON.stringify(message.split("\n")[0]),
    });
    return;
  }
}

function commandError(ctx, kind, command) {
  if (!["allow", "revoke", "block", "ignore"].includes(command)) return "unknown command";
  if (command === "block" && !ctx.blockPath) return "requires blocklist-path";
  if (command === "ignore" && kind !== "pull") return "only applies to pull requests";
  return null;
}

async function commentError(ctx, c) {
  // Anyone with write access can edit others' comments.
  if (c.updated_at !== c.created_at) return "edited comments are not trusted";
  if (!(await hasWriteAccess(ctx, c.user.login))) return `${c.user.login} does not have write access`;
  return null;
}

// Why a writer exempts this PR, or null: one reopened it, or it carries
// ignore-label and one added it or commented `/vouch ignore`. `reopenedBy` is
// the sender of a reopened event, which the events API may not list yet.
async function exemption(ctx, pr, reopenedBy) {
  if (await hasWriteAccess(ctx, reopenedBy)) return `reopened by ${reopenedBy}`;
  const events = await paginate(ctx.token, `${ctx.repoUrl}/issues/${pr.number}/events?per_page=100`);
  for (const e of events) {
    if (e.event === "reopened" && (await hasWriteAccess(ctx, e.actor?.login))) {
      return `reopened by ${e.actor.login}`;
    }
  }

  if (!pr.labels?.some((l) => l.name === ctx.ignoreLabel)) return null;
  for (const e of events) {
    if (e.event === "labeled" && e.label?.name === ctx.ignoreLabel && (await hasWriteAccess(ctx, e.actor?.login))) {
      return `labeled ${ctx.ignoreLabel} by ${e.actor.login}`;
    }
  }
  const comments = await paginate(ctx.token, `${ctx.repoUrl}/issues/${pr.number}/comments?per_page=100`);
  for (const c of comments) {
    if (parseVouch(c.body ?? "").includes("ignore") && (await commentError(ctx, c)) === null) {
      return `/vouch ignore by ${c.user.login}`;
    }
  }
  return null;
}

// Closes `pr` if it is open and its author is blocked, or neither listed nor
// a writer. Write access and writer exemptions override the blocklist.
async function enforce(ctx, pr, reopenedBy) {
  const author = pr.user.login;
  if (pr.state !== "open") return;
  const blocked = ctx.block !== null && isApproved(ctx.block.logins, author);
  if (!blocked && isApproved(ctx.allow.logins, author)) return;
  if (await hasWriteAccess(ctx, author)) return;
  const why = await exemption(ctx, pr, reopenedBy);
  if (why) {
    console.log(`Leaving #${pr.number} open: ${why}.`);
    return;
  }
  console.log(
    `${ctx.dryRun ? "Would close" : "Closing"} #${pr.number}: ` +
      `${author} is ${blocked ? "blocked" : "not an approved contributor"}.`,
  );
  const reason = blocked ? "blocked" : "not-approved";
  const url = prUrl(ctx, pr.number);
  if (ctx.dryRun) {
    audit(ctx, "comment", { pr: url, author });
    audit(ctx, "close", { pr: url, author, reason });
    return;
  }
  const res = await github(ctx.token, `${ctx.repoUrl}/issues/${pr.number}/comments`, {
    method: "POST",
    body: { body: renderMessage(blocked ? ctx.blockedMessage : ctx.message, author) },
  });
  audit(ctx, "comment", { pr: url, author, url: (await res.json()).html_url });
  await github(ctx.token, `${ctx.repoUrl}/pulls/${pr.number}`, {
    method: "PATCH",
    body: { state: "closed" },
  });
  audit(ctx, "close", { pr: url, author, reason });
  ctx.closed.push(pr.number);
}

async function getPull(ctx, number) {
  return (await github(ctx.token, `${ctx.repoUrl}/pulls/${number}`)).json();
}

async function getIssue(ctx, number) {
  return (await github(ctx.token, `${ctx.repoUrl}/issues/${number}`)).json();
}

async function loadLists(ctx) {
  ctx.allow = await readList(ctx, ctx.allowPath);
  if (ctx.allow.logins.size === 0) {
    // Almost certainly a misconfiguration; refuse to close every PR.
    throw new Error(`Approved contributors list ${ctx.permsRepo}:${ctx.allowPath} is empty`);
  }
  // Unlike the allowlist, an empty blocklist is normal, but it must exist.
  ctx.block = ctx.blockPath ? await readList(ctx, ctx.blockPath) : null;
}

async function onPullRequest(ctx, number, reopenedBy) {
  await loadLists(ctx);
  await enforce(ctx, await getPull(ctx, number), reopenedBy);
}

// Applies each /vouch line of a comment, in order, to the author of the PR or
// issue. "allow" adds them to the allowlist, "revoke" removes them, "block"
// adds them to the blocklist, and "ignore" labels the PR so it is never
// closed. While an author is blocked, allow and revoke are ignored. Once the
// lists are updated, the last allow reopens the PR, or the last revoke or
// block closes it if it no longer passes. On an issue, only the lists change.
async function onComment(ctx, commentId) {
  const res = await github(ctx.token, `${ctx.repoUrl}/issues/comments/${commentId}`, { allow404: true });
  if (!res) return console.log(`Comment ${commentId} was deleted.`);
  const c = await res.json();
  const parsed = parseVouch(c.body ?? "");
  if (parsed.length === 0) return console.log("Not a /vouch comment.");
  const [, kind, number] = /\/(pull|issues)\/(\d+)#/.exec(c.html_url) ?? [];
  if (!number) return console.log(`Ignoring ${c.html_url}: not a pull request or issue.`);
  const commands = parsed.filter((command) => {
    const error = commandError(ctx, kind, command);
    if (error) console.log(`Ignoring "/vouch ${command}" in ${c.html_url}: ${error}.`);
    return !error;
  });
  if (commands.length === 0) return;
  const error = await commentError(ctx, c);
  if (error) return console.log(`Ignoring ${c.html_url}: ${error}.`);

  await loadLists(ctx);

  const pr = kind === "pull" ? await getPull(ctx, number) : null;
  const author = (pr ?? (await getIssue(ctx, number))).user.login;
  const by = `by ${c.user.login}\n\nVia: ${c.html_url}`;
  const on = pr ? { pr: prUrl(ctx, number) } : { issue: `${ctx.serverUrl}/${ctx.repo}/issues/${number}` };
  // "reopen" or "enforce", from the last allow, revoke, or block applied.
  let settle = null;
  let ignored = false;

  for (const command of commands) {
    if (command === "ignore") {
      ignored = true;
      if (pr.labels?.some((l) => l.name === ctx.ignoreLabel)) continue;
      console.log(`Labeling #${pr.number} ${ctx.ignoreLabel}.`);
      if (!ctx.dryRun) {
        await github(ctx.token, `${ctx.repoUrl}/issues/${pr.number}/labels`, {
          method: "POST",
          body: { labels: [ctx.ignoreLabel] },
        });
      }
      pr.labels = [...(pr.labels ?? []), { name: ctx.ignoreLabel }];
      audit(ctx, "label", { pr: prUrl(ctx, pr.number), label: ctx.ignoreLabel, via: c.html_url });
      continue;
    }

    if (command === "block") {
      console.log(`Blocking ${author} (${c.html_url}).`);
      await updateList(
        ctx,
        ctx.block,
        (t) => (isApproved(parseList(t), author) ? null : appendLogin(t, author)),
        `block ${author} ${by}`,
        on,
      );
      settle = "enforce";
      continue;
    }

    if (isApproved(ctx.block?.logins ?? new Set(), author)) {
      console.log(`Ignoring "/vouch ${command}" for ${author}: they are on the blocklist.`);
      continue;
    }

    if (command === "revoke") {
      console.log(`Revoking ${author} (${c.html_url}).`);
      await updateList(
        ctx,
        ctx.allow,
        (t) => (isApproved(parseList(t), author) ? removeLogin(t, author) : null),
        `revoke ${author} ${by}`,
        on,
      );
      settle = "enforce";
      continue;
    }

    console.log(`Allowing ${author} (${c.html_url}).`);
    await updateList(
      ctx,
      ctx.allow,
      (t) => (isApproved(parseList(t), author) ? null : appendLogin(t, author)),
      `allow ${author} ${by}`,
      on,
    );
    settle = "reopen";
  }

  if (!pr) return;
  if (settle === "reopen" && pr.state === "closed" && !pr.merged) {
    await reopen(ctx, pr.number, c.html_url);
  } else if (settle === "enforce" && pr.state === "open") {
    if (ignored) console.log(`Leaving #${pr.number} open: /vouch ignore by ${c.user.login}.`);
    else await enforce(ctx, pr);
  }
}

async function reopen(ctx, number, via) {
  console.log(`${ctx.dryRun ? "Would reopen" : "Reopening"} #${number}.`);
  try {
    if (!ctx.dryRun) {
      await github(ctx.token, `${ctx.repoUrl}/pulls/${number}`, {
        method: "PATCH",
        body: { state: "open" },
      });
    }
    audit(ctx, "reopen", { pr: prUrl(ctx, number), via });
  } catch (err) {
    // e.g. the head branch was deleted.
    console.log(`::warning::Could not reopen #${number}: ${err.message}`);
  }
}

// Only the event name, action, PR or comment number, and reopen sender are
// taken from the payload; everything else is re-read from the API.
async function dispatch(ctx) {
  const event = process.env.GITHUB_EVENT_NAME;
  const payload = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, "utf8"));
  if (event === "pull_request_target") {
    if (!["opened", "reopened"].includes(payload.action)) {
      return console.log(`Nothing to do for pull_request_target.${payload.action}.`);
    }
    const reopenedBy = payload.action === "reopened" ? payload.sender?.login : undefined;
    return onPullRequest(ctx, payload.pull_request.number, reopenedBy);
  }
  if (event === "issue_comment") {
    if (payload.action !== "created") return console.log(`Nothing to do for issue_comment.${payload.action}.`);
    return onComment(ctx, payload.comment.id);
  }
  throw new Error(`Unsupported event "${event}": use pull_request_target and issue_comment`);
}

async function run() {
  const apiUrl = process.env.GITHUB_API_URL ?? "https://api.github.com";
  const token = input("token", { required: true });
  const dryRun = input("dry-run") || "false";
  if (dryRun !== "true" && dryRun !== "false") {
    throw new Error(`dry-run must be "true" or "false", got "${dryRun}"`);
  }
  const ctx = {
    apiUrl,
    serverUrl: process.env.GITHUB_SERVER_URL ?? "https://github.com",
    repo: process.env.GITHUB_REPOSITORY,
    repoUrl: `${apiUrl}/repos/${process.env.GITHUB_REPOSITORY}`,
    dryRun: dryRun === "true",
    token,
    message: input("message", { required: true }),
    permsRepo: input("permissions-repo", { required: true }),
    permsRef: input("permissions-ref"),
    permsToken: input("permissions-token") || token,
    allowPath: input("allowlist-path", { required: true }),
    blockPath: input("blocklist-path"),
    ignoreLabel: input("ignore-label") || "vouch-ignore",
    writers: new Map(),
    audit: [],
    closed: [],
  };
  try {
    if (ctx.blockPath) ctx.blockedMessage = input("blocked-message", { required: true });
    parsePair(ctx.permsRepo, "permissions-repo");
    await dispatch(ctx);
    setOutput("closed", JSON.stringify(ctx.closed));
  } finally {
    // Also on failure, so partial runs are accounted for.
    printAudit(ctx);
  }
}

run().catch((err) => {
  console.log(`::error::${err.message}`);
  process.exitCode = 1;
});
