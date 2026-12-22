import { appendFileSync, readFileSync } from "node:fs";
import {
  appendLogin,
  contentsUrl,
  isApproved,
  nextLink,
  parseList,
  parsePair,
  parseTriageMarker,
  parseVouch,
  quoteIntroduction,
  removeLogin,
  renderMessage,
  triageMarker,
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
  if (!["allow", "revoke", "reject", "block", "ignore"].includes(command)) return "unknown command";
  if (command === "block" && !ctx.blockPath) return "requires blocklist-path";
  if (command === "ignore" && kind !== "pull" && !ctx.introPrefix) return "only applies to pull requests";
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

const DISPATCH_EVENT = "approved-contributors-vouch";

async function getVouchComment(token, repoUrl, commentId) {
  const res = await github(token, `${repoUrl}/issues/comments/${commentId}`, { allow404: true });
  if (!res) return console.log(`Comment ${commentId} was deleted.`);
  const c = await res.json();
  if (parseVouch(c.body ?? "").length === 0) return console.log("Not a /vouch comment.");
  const [, kind, number] = /\/(pull|issues)\/(\d+)#/.exec(c.html_url) ?? [];
  if (!number) return console.log(`Ignoring ${c.html_url}: not a pull request or issue.`);
  return { c, kind, number };
}

// In the permissions repo, only comments on triage issues count, and they act
// on the introduction the triage issue tracks.
async function onComment(ctx, commentId) {
  if (!ctx.inPermsRepo) {
    const got = await getVouchComment(ctx.token, ctx.repoUrl, commentId);
    return got && applyVouch(ctx, got.c, got.kind, got.number);
  }
  const got = await getVouchComment(ctx.permsToken, ctx.permsRepoUrl, commentId);
  if (!got) return;
  const { c, kind, number } = got;
  if (kind !== "issues") return console.log(`Ignoring ${c.html_url}: not a triage issue.`);
  const triage = await (await github(ctx.permsToken, `${ctx.permsRepoUrl}/issues/${number}`)).json();
  const target = parseTriageMarker(triage.body);
  if (!target) return console.log(`Ignoring ${c.html_url}: not a triage issue.`);
  setRepo(ctx, target.repo);
  return applyVouch(ctx, c, "issues", String(target.number), { triage });
}

// A /vouch comment on an introduction in a protected repo, forwarded by that
// repo's run. Only its repository and comment ID are taken from the payload.
async function onForwarded(ctx, clientPayload) {
  const { repository, comment_id: commentId } = clientPayload;
  parsePair(repository ?? "", "client_payload.repository");
  if (!/^\d+$/.test(String(commentId))) throw new Error(`client_payload.comment_id must be a number, got "${commentId}"`);
  setRepo(ctx, repository);
  const got = await getVouchComment(ctx.token, ctx.repoUrl, commentId);
  if (!got) return;
  if (got.kind !== "issues") return console.log(`Ignoring ${got.c.html_url}: not an introduction.`);
  return applyVouch(ctx, got.c, got.kind, got.number, { forwarded: true });
}

// Hands a /vouch comment on an introduction to the permissions repo, whose
// run carries it out.
async function forward(ctx, c, issue) {
  console.log(`${ctx.dryRun ? "Would forward" : "Forwarding"} ${c.html_url} to ${ctx.permsRepo}.`);
  if (!ctx.dryRun) {
    await github(ctx.permsToken, `${ctx.permsRepoUrl}/dispatches`, {
      method: "POST",
      body: { event_type: DISPATCH_EVENT, client_payload: { repository: ctx.repo, comment_id: c.id } },
    });
  }
  audit(ctx, "forward", { issue: issueUrl(ctx, issue.number), via: c.html_url, to: ctx.permsRepo });
}

// Applies each /vouch line of a comment, in order, to the author of the PR or
// issue. "allow" adds them to the allowlist, "revoke" and "reject" remove
// them, "block" adds them to the blocklist, and "ignore" labels the PR (or
// introduction) so it is never closed. While an author is blocked, allow,
// revoke, and reject are ignored. Once the lists are updated, the last
// command settles the PR or introduction; other issues only get list
// changes. Introductions are only settled from the permissions repo; a
// protected repo forwards commands on them there.
async function applyVouch(ctx, c, kind, number, { triage = null, forwarded = false } = {}) {
  const commands = parseVouch(c.body ?? "").filter((command) => {
    const error = commandError(ctx, kind, command);
    if (error) console.log(`Ignoring "/vouch ${command}" in ${c.html_url}: ${error}.`);
    return !error;
  });
  if (commands.length === 0) return;
  const error = await commentError(ctx, c);
  if (error) return console.log(`Ignoring ${c.html_url}: ${error}.`);

  const pr = kind === "pull" ? await getPull(ctx, number) : null;
  const issue = pr ? null : await getIssue(ctx, number);
  const intro = issue !== null && isIntroduction(ctx, issue);
  if (forwarded && !intro) return console.log(`Ignoring ${c.html_url}: not an introduction.`);
  if (intro && !ctx.inPermsRepo) return forward(ctx, c, issue);

  await loadLists(ctx);

  const target = pr ?? issue;
  const author = target.user.login;
  const url = pr ? prUrl(ctx, number) : issueUrl(ctx, number);
  const by = `by ${c.user.login}\n\nVia: ${c.html_url}${triage ? `\nFor: ${url}` : ""}`;
  const on = pr ? { pr: url } : { issue: url };
  // The last allow, revoke, reject, or block applied, or an introduction's
  // ignore.
  let settle = null;
  let ignored = false;

  for (const command of commands) {
    if (command === "ignore") {
      if (!pr && !intro) {
        console.log(`Ignoring "/vouch ignore" in ${c.html_url}: not a pull request or introduction.`);
        continue;
      }
      ignored = true;
      if (intro) settle = "ignore";
      await addIgnoreLabel(ctx, target, on, c.html_url);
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
      settle = "block";
      continue;
    }

    if (isApproved(ctx.block?.logins ?? new Set(), author)) {
      console.log(`Ignoring "/vouch ${command}" for ${author}: they are on the blocklist.`);
      continue;
    }

    if (command === "revoke" || command === "reject") {
      console.log(`${command === "reject" ? "Rejecting" : "Revoking"} ${author} (${c.html_url}).`);
      await updateList(
        ctx,
        ctx.allow,
        (t) => (isApproved(parseList(t), author) ? removeLogin(t, author) : null),
        `${command} ${author} ${by}`,
        on,
      );
      settle = command;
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
    settle = "allow";
  }

  if (intro && settle) return settleIntroduction(ctx, issue, settle, c, triage);
  if (!pr || !settle) return;
  if (settle === "allow" && pr.state === "closed" && !pr.merged) {
    await reopen(ctx, pr.number, c.html_url);
  } else if (settle !== "allow" && pr.state === "open") {
    if (ignored) console.log(`Leaving #${pr.number} open: /vouch ignore by ${c.user.login}.`);
    else await enforce(ctx, pr);
  }
}

async function addIgnoreLabel(ctx, target, on, via) {
  if (target.labels?.some((l) => l.name === ctx.ignoreLabel)) return;
  console.log(`Labeling #${target.number} ${ctx.ignoreLabel}.`);
  if (!ctx.dryRun) {
    await github(ctx.token, `${ctx.repoUrl}/issues/${target.number}/labels`, {
      method: "POST",
      body: { labels: [ctx.ignoreLabel] },
    });
  }
  target.labels = [...(target.labels ?? []), { name: ctx.ignoreLabel }];
  audit(ctx, "label", { ...on, label: ctx.ignoreLabel, via });
}

// Carries out the decision on an open introduction with a bot comment and
// close (except "ignore", which only labels it), then closes its triage
// issue.
async function settleIntroduction(ctx, issue, settle, c, triage) {
  const url = issueUrl(ctx, issue.number);
  const author = issue.user.login;
  const outcome = {
    allow: [ctx.introAllowedMessage, "completed", "allowed"],
    revoke: [ctx.introRejectedMessage, "not_planned", "rejected"],
    reject: [ctx.introRejectedMessage, "not_planned", "rejected"],
    block: [ctx.introBlockedMessage, "not_planned", "blocked"],
  }[settle];
  if (outcome && issue.state === "open") {
    const [template, stateReason, reason] = outcome;
    const body = renderMessage(template, author);
    console.log(`${ctx.dryRun ? "Would close" : "Closing"} introduction #${issue.number}: ${reason}.`);
    const earlier = await earlierPost(ctx, issue.number, body);
    if (earlier) {
      console.log(`Not posting the message again: ${earlier.html_url} already has it.`);
    } else if (ctx.dryRun) {
      audit(ctx, "comment", { issue: url, author });
    } else {
      const res = await github(ctx.token, `${ctx.repoUrl}/issues/${issue.number}/comments`, {
        method: "POST",
        body: { body },
      });
      audit(ctx, "comment", { issue: url, author, url: (await res.json()).html_url });
    }
    if (!ctx.dryRun) {
      await github(ctx.token, `${ctx.repoUrl}/issues/${issue.number}`, {
        method: "PATCH",
        body: { state: "closed", state_reason: stateReason },
      });
    }
    audit(ctx, "close", { issue: url, author, reason });
  }
  triage ??= await findTriage(ctx, issue.number);
  if (triage?.state === "open") {
    await setTriageState(ctx, triage, "closed", `\`/vouch ${settle}\` for ${author} by ${c.user.login}, carried out on ${url}.\n\nVia: ${c.html_url}`);
  }
}

function isIntroduction(ctx, issue) {
  return Boolean(ctx.introPrefix) && !issue.pull_request && (issue.title ?? "").startsWith(ctx.introPrefix);
}

function issueUrl(ctx, number) {
  return `${ctx.serverUrl}/${ctx.repo}/issues/${number}`;
}

function setRepo(ctx, repo) {
  ctx.repo = repo;
  ctx.repoUrl = `${ctx.apiUrl}/repos/${repo}`;
}

// The triage issue in the permissions repo for introduction `number`: the
// open one, or with `any`, the most recently updated one in any state.
async function findTriage(ctx, number, { any = false } = {}) {
  const query = any ? "state=all&sort=updated&direction=desc" : "state=open";
  let url = `${ctx.permsRepoUrl}/issues?${query}&per_page=100`;
  while (url) {
    const res = await github(ctx.permsToken, url);
    const found = (await res.json()).find((i) => {
      const m = !i.pull_request && parseTriageMarker(i.body);
      return m && m.repo.toLowerCase() === ctx.repo.toLowerCase() && m.number === Number(number);
    });
    if (found) return found;
    url = nextLink(res.headers.get("link"));
  }
  return null;
}

// Comments `note` on a triage issue, then closes or reopens it.
async function setTriageState(ctx, triage, state, note) {
  const url = `${ctx.serverUrl}/${ctx.permsRepo}/issues/${triage.number}`;
  const close = state === "closed";
  const verb = close ? "close" : "reopen";
  console.log(`${ctx.dryRun ? `Would ${verb}` : close ? "Closing" : "Reopening"} triage issue ${url}.`);
  if (!ctx.dryRun) {
    await github(ctx.permsToken, `${ctx.permsRepoUrl}/issues/${triage.number}/comments`, {
      method: "POST",
      body: { body: note },
    });
    await github(ctx.permsToken, `${ctx.permsRepoUrl}/issues/${triage.number}`, {
      method: "PATCH",
      body: close ? { state, state_reason: "completed" } : { state },
    });
  }
  audit(ctx, `${verb}-triage`, { triage: url });
}

// Link to, and actor of, the latest `kind` event on issue `number`. The
// events API can lag the webhook; then only the issue is linked.
async function lastEvent(ctx, number, kind) {
  const events = await paginate(ctx.token, `${ctx.repoUrl}/issues/${number}/events?per_page=100`);
  const e = events.findLast((x) => x.event === kind);
  return e
    ? { url: `${issueUrl(ctx, number)}#event-${e.id}`, actor: e.actor?.login, at: e.created_at }
    : { url: issueUrl(ctx, number) };
}

// A bot comment on issue `number` with exactly `body`, since it was last
// reopened: left by an earlier run that failed before closing the issue.
async function earlierPost(ctx, number, body) {
  const { at } = await lastEvent(ctx, number, "reopened");
  const comments = await paginate(ctx.token, `${ctx.repoUrl}/issues/${number}/comments?per_page=100`);
  const norm = (text) => (text ?? "").replace(/\r\n/g, "\n").trim();
  return comments.find((c) => c.user?.type === "Bot" && norm(c.body) === norm(body) && (!at || c.created_at > at)) ?? null;
}

function triageBody(ctx, issue) {
  const url = issueUrl(ctx, issue.number);
  const author = issue.user.login;
  const ref = `${ctx.repo}#${issue.number}`;
  const rows = [
    ["`/vouch allow` or `/vouch`", `Add ${author} to the allowlist, post the welcome message on ${ref}, and close it.`],
    ["`/vouch reject`", `Remove ${author} from the allowlist if listed, post the rejection message on ${ref}, and close it as not planned.`],
    ...(ctx.blockPath
      ? [["`/vouch block`", `Add ${author} to the blocklist, post the blocked message on ${ref}, and close it as not planned.`]]
      : []),
    ["`/vouch ignore`", `Label ${ref} \`${ctx.ignoreLabel}\` and leave it open, without a comment.`],
  ];
  return [
    triageMarker(ctx.repo, issue.number),
    `Introduction from [${author}](${ctx.serverUrl}/${author}): ${url}`,
    "",
    quoteIntroduction(issue.body, ctx.repo),
    "",
    "---",
    "",
    `Decide by commenting here with \`/vouch\` commands. The bot carries out the decision on ${ref}, so it isn't publicly attributed to you.`,
    "",
    "| Command | Effect |",
    "|---|---|",
    ...rows.map(([cmd, effect]) => `| ${cmd} | ${effect} |`),
    "",
    "Each line starting with `/vouch` is a command, applied in order; the last one decides what is posted. The rest of your comment stays here. This issue is closed once a decision is carried out, or when the introduction is closed.",
    "",
    `The same commands also work as a comment on ${ref} itself, if you want the decision attributed to your account publicly.`,
  ].join("\n");
}

// Opens a triage issue in the permissions repo for a new introduction from
// someone not already approved.
async function onIssueOpened(ctx, number) {
  const issue = await getIssue(ctx, number);
  if (!isIntroduction(ctx, issue)) return console.log(`#${number} is not an introduction.`);
  if (issue.state !== "open") return console.log(`#${number} is already closed.`);
  const author = issue.user.login;
  await loadLists(ctx);
  const blocked = ctx.block !== null && isApproved(ctx.block.logins, author);
  if (!blocked && isApproved(ctx.allow.logins, author)) return console.log(`${author} is already approved.`);
  if (await hasWriteAccess(ctx, author)) return console.log(`${author} has write access.`);
  if (await findTriage(ctx, number)) return console.log(`#${number} already has a triage issue.`);

  const url = issueUrl(ctx, number);
  console.log(`${ctx.dryRun ? "Would open" : "Opening"} a triage issue for ${url}.`);
  const details = { issue: url, author };
  if (!ctx.dryRun) {
    const res = await github(ctx.permsToken, `${ctx.permsRepoUrl}/issues`, {
      method: "POST",
      body: { title: `Introduction: ${author} (${ctx.repo}#${number})`, body: triageBody(ctx, issue) },
    });
    details.triage = (await res.json()).html_url;
  }
  audit(ctx, "open-triage", details);
}

// Closes the triage issue of an introduction closed by a person, citing the
// close. Bots close introductions only when carrying out a /vouch, which
// closes the triage issue itself.
async function onIssueClosed(ctx, number) {
  const issue = await getIssue(ctx, number);
  if (!isIntroduction(ctx, issue)) return console.log(`#${number} is not an introduction.`);
  if (issue.state !== "closed") return console.log(`#${number} is open again.`);
  if (issue.closed_by?.type === "Bot") return console.log(`#${number} was closed by a bot.`);
  const triage = await findTriage(ctx, number);
  if (!triage) return console.log(`#${number} has no open triage issue.`);
  const event = await lastEvent(ctx, number, "closed");
  const by = event.actor ?? issue.closed_by?.login;
  const as = issue.state_reason ? ` as ${issue.state_reason.replace("_", " ")}` : "";
  await setTriageState(ctx, triage, "closed", `${ctx.repo}#${number} was closed${by ? ` by ${by}` : ""}${as}: ${event.url}`);
}

// Reopens the latest triage issue of a reopened introduction, citing the
// reopen, so it is pending again. An introduction without one gets a new one,
// as if just opened.
async function onIssueReopened(ctx, number) {
  const issue = await getIssue(ctx, number);
  if (!isIntroduction(ctx, issue)) return console.log(`#${number} is not an introduction.`);
  if (issue.state !== "open") return console.log(`#${number} is closed again.`);
  const triage = await findTriage(ctx, number, { any: true });
  if (!triage) return onIssueOpened(ctx, number);
  if (triage.state === "open") return console.log(`#${number} already has an open triage issue.`);
  const event = await lastEvent(ctx, number, "reopened");
  const by = event.actor ? ` by ${event.actor}` : "";
  await setTriageState(ctx, triage, "open", `${ctx.repo}#${number} was reopened${by}: ${event.url}`);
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

// Only the event name, action, PR, issue, or comment number, reopen sender,
// and a forwarded comment's repository are taken from the payload;
// everything else is re-read from the API.
async function dispatch(ctx) {
  const event = process.env.GITHUB_EVENT_NAME;
  const payload = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, "utf8"));
  if (ctx.inPermsRepo) {
    if (event === "issue_comment" && payload.action === "created") return onComment(ctx, payload.comment.id);
    if (event === "repository_dispatch" && payload.action === DISPATCH_EVENT) {
      return onForwarded(ctx, payload.client_payload ?? {});
    }
    return console.log(`Nothing to do for ${event}.${payload.action} in ${ctx.permsRepo}.`);
  }
  if (event === "issues") {
    if (!ctx.introPrefix) return console.log("introduction-prefix is not set.");
    if (payload.action === "opened") return onIssueOpened(ctx, payload.issue.number);
    if (payload.action === "closed") return onIssueClosed(ctx, payload.issue.number);
    if (payload.action === "reopened") return onIssueReopened(ctx, payload.issue.number);
    return console.log(`Nothing to do for issues.${payload.action}.`);
  }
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
  throw new Error(`Unsupported event "${event}": use pull_request_target, issue_comment, and issues`);
}

function warnUnused(names, why) {
  for (const name of names) {
    if (input(name)) console.log(`::warning::Input ${name} is ignored: ${why}.`);
  }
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
    permsRepo: input("permissions-repo", { required: true }),
    permsRef: input("permissions-ref"),
    permsToken: input("permissions-token") || token,
    allowPath: input("allowlist-path", { required: true }),
    blockPath: input("blocklist-path"),
    ignoreLabel: input("ignore-label") || "vouch-ignore",
    introPrefix: input("introduction-prefix"),
    writers: new Map(),
    audit: [],
    closed: [],
  };
  try {
    parsePair(ctx.permsRepo, "permissions-repo");
    ctx.permsRepoUrl = `${apiUrl}/repos/${ctx.permsRepo}`;
    ctx.inPermsRepo = ctx.repo.toLowerCase() === ctx.permsRepo.toLowerCase();
    // Each message is used in only one of the two places the action runs.
    if (ctx.inPermsRepo) {
      if (!ctx.introPrefix) throw new Error("introduction-prefix is required when running in permissions-repo");
      ctx.introAllowedMessage = input("introduction-allowed-message", { required: true });
      ctx.introRejectedMessage = input("introduction-rejected-message", { required: true });
      if (ctx.blockPath) ctx.introBlockedMessage = input("introduction-blocked-message", { required: true });
      warnUnused(["message", "blocked-message"], `only used outside ${ctx.permsRepo}`);
    } else {
      ctx.message = input("message", { required: true });
      if (ctx.blockPath) ctx.blockedMessage = input("blocked-message", { required: true });
      warnUnused(
        ["introduction-allowed-message", "introduction-rejected-message", "introduction-blocked-message"],
        `only used in ${ctx.permsRepo}`,
      );
    }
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
