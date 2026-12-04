import { appendFileSync } from "node:fs";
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

// How far back to look for /vouch comments; generous so that delayed or
// skipped scheduled runs don't miss any.
const VOUCH_LOOKBACK_MS = 24 * 60 * 60 * 1000;

// Only PRs opened this recently are closed; older ones are left alone.
const CLOSE_MAX_AGE_MS = 24 * 60 * 60 * 1000;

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

async function github(token, url, { method = "GET", body, allow404 = false } = {}) {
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
// 404 means the user has no access to the repository.
async function hasWriteAccess(ctx, login) {
  const res = await github(
    ctx.token,
    `${ctx.repoUrl}/collaborators/${encodeURIComponent(login)}/permission`,
    { allow404: true },
  );
  if (!res) return false;
  const { permission } = await res.json();
  return permission === "admin" || permission === "write";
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

// In dry-run, only the in-memory list changes, so later decisions in the
// run match what a real run would do.
async function writeList(ctx, list, text, message, pr) {
  if (!ctx.dryRun) {
    const res = await github(ctx.permsToken, contentsUrl(ctx.apiUrl, ctx.permsRepo, list.path), {
      method: "PUT",
      body: {
        message,
        content: Buffer.from(text).toString("base64"),
        sha: list.sha,
        ...(ctx.permsRef && { branch: ctx.permsRef }),
      },
    });
    list.sha = (await res.json()).content.sha;
  }
  list.text = text;
  list.logins = parseList(text);
  audit(ctx, "commit", {
    file: `${ctx.permsRepo}:${list.path}`,
    ...(!ctx.dryRun && { sha: list.sha }),
    pr: prUrl(ctx, pr),
    message: JSON.stringify(message.split("\n")[0]),
  });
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
    // e.g. the head branch was deleted; don't let one PR block the sweep.
    console.log(`::warning::Could not reopen #${number}: ${err.message}`);
  }
}

async function readTeam(ctx) {
  const [org, slug] = parsePair(ctx.vouchTeam, "vouch-team");
  const members = await paginate(
    ctx.permsToken,
    `${ctx.apiUrl}/orgs/${org}/teams/${slug}/members?per_page=100`,
    { allow404: true },
  );
  if (!members) {
    throw new Error(
      `Cannot read team ${ctx.vouchTeam}: check that it exists and that ` +
        "permissions-token has organization Members: read permission",
    );
  }
  return new Set(members.map((m) => m.login.toLowerCase()));
}

// The first vouch-team member to have reopened the PR, or undefined.
async function teamReopener(ctx, team, number) {
  const events = await paginate(ctx.token, `${ctx.repoUrl}/issues/${number}/events?per_page=100`);
  return events.find((e) => e.event === "reopened" && team.has(e.actor?.login?.toLowerCase()))
    ?.actor.login;
}

// Acts on recent /vouch comments by vouch-team members. Between "allow" and
// "revoke", only each PR author's latest vouch counts, so re-reading the same
// comments every run is idempotent. "allow" adds the author to the allowlist
// and reopens PRs closed before the vouch; "revoke" removes them. "block"
// adds the author to the blocklist, which overrides any allow; only a manual
// edit of the blocklist undoes it. "ignore" applies to its PR only, not the
// author; returns the numbers of ignored PRs.
async function processVouches(ctx, team, allow, block) {
  const since = new Date(Date.now() - VOUCH_LOOKBACK_MS).toISOString();
  const comments = await paginate(
    ctx.token,
    `${ctx.repoUrl}/issues/comments?since=${encodeURIComponent(since)}&per_page=100`,
  );
  comments.sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at) || a.id - b.id);

  const ignored = new Set();
  const pulls = new Map();
  // Lowercased author -> { last, allows, block }. `allows` holds the allow
  // vouches since the author's most recent revoke; `block` is the latest block.
  const byAuthor = new Map();
  for (const c of comments) {
    const command = parseVouch(c.body ?? "");
    const number = /\/pull\/(\d+)#/.exec(c.html_url)?.[1];
    if (command === null || !number) continue;

    const maintainer = c.user.login;
    if (!team.has(maintainer.toLowerCase())) {
      console.log(`Ignoring ${c.html_url}: ${maintainer} is not in ${ctx.vouchTeam}.`);
      continue;
    }
    // Anyone with write access can edit others' comments.
    if (c.updated_at !== c.created_at) {
      console.log(`Ignoring ${c.html_url}: edited comments are not trusted.`);
      continue;
    }
    if (!["allow", "revoke", "block", "ignore"].includes(command)) {
      console.log(`Ignoring ${c.html_url}: unknown command "/vouch ${command}".`);
      continue;
    }
    if (command === "block" && !block) {
      console.log(`Ignoring ${c.html_url}: "/vouch block" requires blocklist-path.`);
      continue;
    }
    if (command === "ignore") {
      ignored.add(Number(number));
      continue;
    }

    if (!pulls.has(number)) {
      pulls.set(number, await (await github(ctx.token, `${ctx.repoUrl}/pulls/${number}`)).json());
    }
    const pr = pulls.get(number);
    const key = pr.user.login.toLowerCase();
    const state = byAuthor.get(key) ?? { allows: [] };
    if (command === "block") {
      state.block = { c, pr };
    } else {
      if (command === "revoke") state.allows = [];
      else state.allows.push({ c, pr });
      state.last = { c, command, pr };
    }
    byAuthor.set(key, state);
  }

  for (const { last, allows, block: blockVouch } of byAuthor.values()) {
    const author = (last ?? blockVouch).pr.user.login;
    if (blockVouch && !isApproved(block.logins, author)) {
      console.log(`Adding ${author} to the blocklist (${blockVouch.c.html_url}).`);
      await writeList(
        ctx,
        block,
        appendLogin(block.text, author),
        `block ${author} by ${blockVouch.c.user.login}\n\nVia: ${blockVouch.c.html_url}`,
        blockVouch.pr.number,
      );
    }
    if (!last) continue;
    if (block && isApproved(block.logins, author)) {
      console.log(`Ignoring "/vouch ${last.command}" for ${author}: they are on the blocklist.`);
      continue;
    }
    const listed = isApproved(allow.logins, author);
    if (last.command === "revoke") {
      if (!listed) continue;
      console.log(`Removing ${author} from the allowlist (${last.c.html_url}).`);
      await writeList(
        ctx,
        allow,
        removeLogin(allow.text, author),
        `revoke ${author} by ${last.c.user.login}\n\nVia: ${last.c.html_url}`,
        last.pr.number,
      );
      continue;
    }
    if (!listed) {
      console.log(`Adding ${author} to the allowlist (${last.c.html_url}).`);
      await writeList(
        ctx,
        allow,
        appendLogin(allow.text, author),
        `allow ${author} by ${last.c.user.login}\n\nVia: ${last.c.html_url}`,
        last.pr.number,
      );
    }
    const reopened = new Set();
    for (const { c, pr } of allows) {
      if (reopened.has(pr.number)) continue;
      if (pr.state === "closed" && !pr.merged && Date.parse(pr.closed_at) < Date.parse(c.created_at)) {
        reopened.add(pr.number);
        await reopen(ctx, pr.number, c.html_url);
      }
    }
  }
  return ignored;
}

// Write access exempts an author from both lists. PRs the vouch team ignored
// or ever reopened are left alone, so the team can admit a single PR without
// allowing its author.
async function closeUnapproved(ctx, team, ignored, allow, block) {
  const writers = new Map();
  const closed = [];
  const cutoff = Date.now() - CLOSE_MAX_AGE_MS;
  let url = `${ctx.repoUrl}/pulls?state=open&sort=created&direction=desc&per_page=100`;
  const recent = [];
  while (url) {
    const res = await github(ctx.token, url);
    const page = await res.json();
    const fresh = page.filter((pr) => Date.parse(pr.created_at) >= cutoff);
    recent.push(...fresh);
    // Newest first, so a page with any old PR is the last one we need.
    url = fresh.length === page.length ? nextLink(res.headers.get("link")) : null;
  }
  for (const pr of recent) {
    const author = pr.user.login;
    const blocked = block !== null && isApproved(block.logins, author);
    if (!blocked && isApproved(allow.logins, author)) continue;
    if (ignored.has(pr.number)) {
      console.log(`Leaving #${pr.number} open: /vouch ignore.`);
      continue;
    }
    if (!writers.has(author)) writers.set(author, await hasWriteAccess(ctx, author));
    if (writers.get(author)) continue;
    if (team) {
      const reopener = await teamReopener(ctx, team, pr.number);
      if (reopener) {
        console.log(`Leaving #${pr.number} open: reopened by ${reopener} of ${ctx.vouchTeam}.`);
        continue;
      }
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
      continue;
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
    closed.push(pr.number);
  }
  return closed;
}

// Deliberately ignores the triggering event's payload: every decision comes
// from the API, so nothing a PR author controls can influence this run.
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
    vouchTeam: input("vouch-team"),
    audit: [],
  };
  try {
    await sweep(ctx);
  } finally {
    // Also on failure, so partial runs are accounted for.
    printAudit(ctx);
  }
}

async function sweep(ctx) {
  if (ctx.blockPath) ctx.blockedMessage = input("blocked-message", { required: true });
  parsePair(ctx.permsRepo, "permissions-repo");

  const allow = await readList(ctx, ctx.allowPath);
  if (allow.logins.size === 0) {
    // Almost certainly a misconfiguration; refuse to close every PR.
    throw new Error(`Approved contributors list ${ctx.permsRepo}:${ctx.allowPath} is empty`);
  }
  // Unlike the allowlist, an empty blocklist is normal, but it must exist.
  const block = ctx.blockPath ? await readList(ctx, ctx.blockPath) : null;
  const team = ctx.vouchTeam ? await readTeam(ctx) : null;
  const ignored = team ? await processVouches(ctx, team, allow, block) : new Set();

  const closed = await closeUnapproved(ctx, team, ignored, allow, block);
  if (!ctx.dryRun) {
    console.log(closed.length ? `Closed ${closed.length} pull request(s).` : "Nothing to close.");
  }
  setOutput("closed", JSON.stringify(closed));
}

run().catch((err) => {
  console.log(`::error::${err.message}`);
  process.exitCode = 1;
});
