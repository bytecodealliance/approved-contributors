import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const MAIN = new URL("../src/main.js", import.meta.url).pathname;
const json = { "Content-Type": "application/json" };
const b64 = (s) => Buffer.from(s).toString("base64");

const T0 = "2026-11-16T10:00:00Z";
const T1 = "2026-11-16T10:05:00Z";

const pr = (number, login, extra = {}) => ({
  number,
  state: "open",
  merged: false,
  closed_at: null,
  labels: [],
  user: { login },
  ...extra,
});
const closed = (number, login, extra = {}) => pr(number, login, { state: "closed", closed_at: T0, ...extra });

const comment = (id, login, body, number = 7, extra = {}) => ({
  id,
  body,
  user: { login },
  created_at: T1,
  updated_at: T1,
  html_url: `https://github.com/org/proj/pull/${number}#issuecomment-${id}`,
  ...extra,
});
const issueComment = (id, login, body, number = 9, extra = {}) =>
  comment(id, login, body, number, {
    html_url: `https://github.com/org/proj/issues/${number}#issuecomment-${id}`,
    ...extra,
  });
const issue = (number, login) => ({ number, state: "open", user: { login } });

const opened = (number) => ({ name: "pull_request_target", payload: { action: "opened", pull_request: { number } } });
const reopened = (number, sender) => ({
  name: "pull_request_target",
  payload: { action: "reopened", pull_request: { number }, sender: { login: sender } },
});
const commented = (id) => ({ name: "issue_comment", payload: { action: "created", comment: { id } } });

// Runs main.js for one event against a mock GitHub API. Returns the requests
// it made, plus the list texts as last written.
//   event:       { name, payload }
//   block:       blocklist text (undefined: blocklist-path unset)
//   pulls:       PR number -> PR object for GET /pulls/:n; PATCH updates it,
//                so runs sharing the object see each other's closes
//   issues:      issue number -> issue object for GET /issues/:n
//   permissions: login -> repo permission (absent: 404)
//   comments:    comment id -> comment for GET /issues/comments/:id; also
//                served per PR for GET /issues/:n/comments
//   events:      PR number -> issue events for GET /issues/:n/events
//   conflicts:   number of list PUTs that get a 409 (after a concurrent edit)
//   fail:        "METHOD /path" requests that always get a 500
//   flaky:       "METHOD /path" -> number of initial requests that get a 500
async function runAction({
  event,
  list,
  listStatus = 200,
  block,
  blockStatus = 200,
  blockedMessage = "Blocked @{author}",
  permissionsToken = "list-tok",
  permissions = {},
  comments = [],
  pulls = {},
  issues = {},
  events = {},
  conflicts = 0,
  fail = [],
  flaky = {},
  dryRun = "",
  ignoreLabel = "",
  serverUrl,
  repository = "org/proj",
  introPrefix = "",
  triage = {},
  govComments = [],
}) {
  const requests = [];
  const files = {
    "approved.txt": { text: list, sha: "sha0", status: listStatus },
    "blocked.txt": { text: block, sha: "sha0", status: blockStatus },
  };
  const byId = Object.fromEntries(comments.map((c) => [c.id, c]));

  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      requests.push({ method: req.method, url: req.url, auth: req.headers.authorization, body });
      const url = new URL(req.url, "http://x");
      const path = url.pathname;
      const key = `${req.method} ${path}`;
      if (fail.includes(key)) return res.writeHead(500).end("{}");
      if (flaky[key] > 0) {
        flaky[key]--;
        return res.writeHead(502).end("{}");
      }
      const file = files[/^\/repos\/org\/gov\/contents\/(.*)$/.exec(path)?.[1]];
      if (file) {
        if (req.method === "PUT") {
          if (conflicts > 0) {
            conflicts--;
            // Someone else committed in the meantime.
            file.text += "concurrent\n";
            file.sha = `sha${Number(file.sha.slice(3)) + 1}`;
          }
          const put = JSON.parse(body);
          if (put.sha !== file.sha) return res.writeHead(409).end("{}");
          file.text = Buffer.from(put.content, "base64").toString();
          file.sha = `sha${Number(file.sha.slice(3)) + 1}`;
          return res.writeHead(200, json).end(JSON.stringify({ content: { sha: file.sha } }));
        }
        if (file.status !== 200) return res.writeHead(file.status).end("{}");
        return res.writeHead(200, json).end(JSON.stringify({ content: b64(file.text), sha: file.sha }));
      }
      if (path === "/repos/org/gov/issues") {
        if (req.method === "POST") {
          const n = 100 + Object.keys(triage).length;
          triage[n] = { number: n, state: "open", ...JSON.parse(body) };
          return res.writeHead(201, json).end(JSON.stringify({ html_url: `https://github.com/org/gov/issues/${n}` }));
        }
        const open = Object.values(triage).filter((t) => t.state === "open");
        return res.writeHead(200, json).end(JSON.stringify(open));
      }
      const gov = /^\/repos\/org\/gov\/issues\/(\d+)$/.exec(path);
      if (gov) {
        if (req.method === "PATCH") Object.assign(triage[gov[1]], JSON.parse(body));
        return res.writeHead(200, json).end(JSON.stringify(triage[gov[1]]));
      }
      const govOne = /^\/repos\/org\/gov\/issues\/comments\/(\d+)$/.exec(path);
      if (govOne) {
        const found = govComments.find((c) => String(c.id) === govOne[1]);
        if (!found) return res.writeHead(404).end("{}");
        return res.writeHead(200, json).end(JSON.stringify(found));
      }
      if (req.method === "PATCH" && /^\/repos\/org\/proj\/issues\/\d+$/.test(path)) {
        Object.assign(issues[path.split("/").pop()], JSON.parse(body));
        return res.writeHead(200, json).end("{}");
      }
      const pull = /^\/repos\/org\/proj\/pulls\/(\d+)$/.exec(path);
      if (req.method === "GET" && pull) {
        return res.writeHead(200, json).end(JSON.stringify(pulls[pull[1]]));
      }
      if (req.method === "PATCH" && pulls[pull?.[1]]) {
        Object.assign(pulls[pull[1]], JSON.parse(body));
        return res.writeHead(200, json).end("{}");
      }
      const iss = /^\/repos\/org\/proj\/issues\/(\d+)$/.exec(path);
      if (req.method === "GET" && iss) {
        return res.writeHead(200, json).end(JSON.stringify(issues[iss[1]]));
      }
      if (path.startsWith("/repos/org/proj/collaborators/")) {
        const login = decodeURIComponent(path.split("/")[5]);
        if (!(login in permissions)) return res.writeHead(404).end("{}");
        return res.writeHead(200, json).end(JSON.stringify({ permission: permissions[login] }));
      }
      const one = /^\/repos\/org\/proj\/issues\/comments\/(\d+)$/.exec(path);
      if (one) {
        if (!byId[one[1]]) return res.writeHead(404).end("{}");
        return res.writeHead(200, json).end(JSON.stringify(byId[one[1]]));
      }
      const evs = /^\/repos\/org\/proj\/issues\/(\d+)\/events$/.exec(path);
      if (req.method === "GET" && evs) {
        return res.writeHead(200, json).end(JSON.stringify(events[evs[1]] ?? []));
      }
      const onPr = /^\/repos\/org\/proj\/issues\/(\d+)\/comments$/.exec(path);
      if (req.method === "GET" && onPr) {
        const mine = comments.filter((c) => c.html_url.includes(`/pull/${onPr[1]}#`));
        return res.writeHead(200, json).end(JSON.stringify(mine));
      }
      if (req.method === "POST" && onPr) {
        const html_url = `https://github.com/org/proj/pull/${onPr[1]}#issuecomment-c${onPr[1]}`;
        return res.writeHead(201, json).end(JSON.stringify({ html_url }));
      }
      res.writeHead(200, json).end("{}");
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));

  const dir = mkdtempSync(join(tmpdir(), "approved-contributors-"));
  const outputPath = join(dir, "output");
  const eventPath = join(dir, "event.json");
  writeFileSync(outputPath, "");
  writeFileSync(eventPath, JSON.stringify(event.payload));

  const env = {
    PATH: process.env.PATH,
    GITHUB_API_URL: `http://127.0.0.1:${server.address().port}`,
    GITHUB_REPOSITORY: repository,
    GITHUB_OUTPUT: outputPath,
    GITHUB_EVENT_NAME: event.name,
    GITHUB_EVENT_PATH: eventPath,
    "INPUT_PERMISSIONS-REPO": "org/gov",
    "INPUT_PERMISSIONS-REF": "",
    "INPUT_PERMISSIONS-TOKEN": permissionsToken ?? "",
    "INPUT_ALLOWLIST-PATH": "approved.txt",
    "INPUT_BLOCKLIST-PATH": block === undefined ? "" : "blocked.txt",
    INPUT_MESSAGE: "Sorry @{author}",
    "INPUT_BLOCKED-MESSAGE": blockedMessage,
    INPUT_TOKEN: "pr-tok",
    "INPUT_DRY-RUN": dryRun,
    "INPUT_IGNORE-LABEL": ignoreLabel,
    "INPUT_INTRODUCTION-PREFIX": introPrefix,
    "INPUT_ALLOWED-MESSAGE": "Welcome @{author}",
    "INPUT_REJECTED-MESSAGE": "Rejected @{author}",
    ...(serverUrl && { GITHUB_SERVER_URL: serverUrl }),
  };
  const [code, stdout] = await new Promise((resolve) => {
    execFile(process.execPath, [MAIN], { env }, (err, out) => resolve([err ? err.code : 0, out]));
  });
  server.close();
  const writes = requests
    .filter((r) => r.method !== "GET")
    .map((r) => [r.method, r.url, r.auth, JSON.parse(r.body)]);
  return {
    code,
    requests,
    writes,
    listText: files["approved.txt"].text,
    blockText: files["blocked.txt"].text,
    output: readFileSync(outputPath, "utf8"),
    // Audit entries with the timestamp stripped.
    audit: stdout
      .split("\n")
      .filter((l) => /^  \d{4}-\S+Z /.test(l))
      .map((l) => l.trim().replace(/^\S+ /, "")),
    stdout,
  };
}

const short = (writes) => writes.map(([m, u]) => [m, u]);
const closes = (n) => [
  ["POST", `/repos/org/proj/issues/${n}/comments`],
  ["PATCH", `/repos/org/proj/pulls/${n}`],
];
const writer = { permissions: { maint: "write" } };

// pull_request_target

test("opened by an unapproved author: comments and closes", async () => {
  const { code, requests, writes, output } = await runAction({
    event: opened(1),
    pulls: { 1: pr(1, "mallory") },
    list: "alice\n",
  });
  assert.equal(code, 0);
  assert.equal(requests[0].auth, "Bearer list-tok");
  assert.deepEqual(writes, [
    ["POST", "/repos/org/proj/issues/1/comments", "Bearer pr-tok", { body: "Sorry @mallory" }],
    ["PATCH", "/repos/org/proj/pulls/1", "Bearer pr-tok", { state: "closed" }],
  ]);
  assert.equal(output, "closed=[1]\n");
});

test("opened by an approved author: nothing, no permission lookup", async () => {
  const { code, requests, writes, output } = await runAction({
    event: opened(1),
    pulls: { 1: pr(1, "Alice") },
    list: "alice\n",
  });
  assert.equal(code, 0);
  assert.deepEqual(writes, []);
  assert.ok(!requests.some((r) => r.url.includes("/collaborators/")));
  assert.equal(output, "closed=[]\n");
});

test("authors with write access are never closed", async () => {
  for (const [login, perm, closedIt] of [
    ["admin", "admin", false],
    ["writer", "write", false],
    ["reader", "read", true],
    ["outsider", undefined, true],
  ]) {
    const { writes } = await runAction({
      event: opened(1),
      pulls: { 1: pr(1, login) },
      list: "alice\n",
      permissions: perm ? { [login]: perm } : {},
    });
    assert.deepEqual(short(writes), closedIt ? closes(1) : [], login);
  }
});

test("PR already closed by the time the run starts: nothing", async () => {
  const { writes } = await runAction({ event: opened(1), pulls: { 1: closed(1, "mallory") }, list: "alice\n" });
  assert.deepEqual(writes, []);
});

test("other pull_request_target actions are ignored", async () => {
  const { code, requests } = await runAction({
    event: { name: "pull_request_target", payload: { action: "synchronize", pull_request: { number: 1 } } },
    list: "alice\n",
  });
  assert.equal(code, 0);
  assert.equal(requests.length, 0);
});

test("unsupported event fails", async () => {
  const { code, stdout } = await runAction({ event: { name: "schedule", payload: {} }, list: "alice\n" });
  assert.equal(code, 1);
  assert.match(stdout, /::error::Unsupported event "schedule"/);
});

test("permissions token defaults to token input", async () => {
  const { requests } = await runAction({
    event: opened(1),
    pulls: { 1: pr(1, "alice") },
    list: "alice\n",
    permissionsToken: null,
  });
  assert.equal(requests[0].auth, "Bearer pr-tok");
});

test("list fetch failure: fails without closing", async () => {
  const { code, requests } = await runAction({
    event: opened(1),
    pulls: { 1: pr(1, "mallory") },
    list: "",
    listStatus: 404,
  });
  assert.equal(code, 1);
  assert.equal(requests.length, 1);
});

test("empty list: fails without closing", async () => {
  const { code, requests } = await runAction({
    event: opened(1),
    pulls: { 1: pr(1, "mallory") },
    list: "# nobody\n",
  });
  assert.equal(code, 1);
  assert.equal(requests.length, 1);
});

test("reopened by the unapproved author: closed again", async () => {
  const { writes } = await runAction({
    event: reopened(1, "mallory"),
    pulls: { 1: pr(1, "mallory") },
    list: "alice\n",
    ...writer,
  });
  assert.deepEqual(short(writes), closes(1));
});

test("reopened by a writer: stays open, from the payload sender", async () => {
  const { writes, requests, stdout } = await runAction({
    event: reopened(1, "maint"),
    pulls: { 1: pr(1, "newbie") },
    list: "alice\n",
    ...writer,
  });
  assert.deepEqual(writes, []);
  assert.match(stdout, /Leaving #1 open: reopened by maint\./);
  assert.ok(!requests.some((r) => r.url.includes("/events")));
});

test("any past writer reopen counts, even if the author reopened since", async () => {
  const { writes } = await runAction({
    event: reopened(1, "newbie"),
    pulls: { 1: pr(1, "newbie") },
    list: "alice\n",
    ...writer,
    events: { 1: [{ event: "reopened", actor: { login: "maint" } }] },
  });
  assert.deepEqual(writes, []);
});

test("reopens by users without write access don't count", async () => {
  const { writes } = await runAction({
    event: reopened(1, "triager"),
    pulls: { 1: pr(1, "newbie") },
    list: "alice\n",
    permissions: { triager: "read" },
    events: { 1: [{ event: "reopened", actor: { login: "outsider" } }] },
  });
  assert.deepEqual(short(writes), closes(1));
});

test("write access is looked up once per login", async () => {
  const { writes, requests } = await runAction({
    event: reopened(1, "newbie"),
    pulls: { 1: pr(1, "newbie", { labels: [{ name: "vouch-ignore" }] }) },
    list: "alice\n",
    events: {
      1: [
        { event: "reopened", actor: { login: "newbie" } },
        { event: "reopened", actor: { login: "Newbie" } },
        { event: "labeled", label: { name: "vouch-ignore" }, actor: { login: "newbie" } },
      ],
    },
    comments: [comment(1, "newbie", "/vouch ignore", 1)],
  });
  assert.deepEqual(short(writes), closes(1));
  assert.deepEqual(
    requests.filter((r) => r.url.includes("/collaborators/")).map((r) => r.url),
    ["/repos/org/proj/collaborators/newbie/permission"],
  );
});

test("ignore label added by a writer: left alone, even if blocked", async () => {
  const { writes, stdout } = await runAction({
    event: reopened(1, "eve"),
    pulls: { 1: pr(1, "eve", { labels: [{ name: "vouch-ignore" }] }) },
    list: "alice\n",
    block: "eve\n",
    ...writer,
    events: { 1: [{ event: "labeled", label: { name: "vouch-ignore" }, actor: { login: "maint" } }] },
  });
  assert.deepEqual(writes, []);
  assert.match(stdout, /Leaving #1 open: labeled vouch-ignore by maint/);
});

test("ignore label honored via a /vouch ignore comment", async () => {
  const { writes, stdout } = await runAction({
    event: reopened(1, "newbie"),
    pulls: { 1: pr(1, "newbie", { labels: [{ name: "vouch-ignore" }] }) },
    list: "alice\n",
    ...writer,
    // The label was added by the bot's token, which has no write access.
    events: { 1: [{ event: "labeled", label: { name: "vouch-ignore" }, actor: { login: "github-actions[bot]" } }] },
    comments: [comment(1, "maint", "/vouch ignore", 1)],
  });
  assert.deepEqual(writes, []);
  assert.match(stdout, /Leaving #1 open: \/vouch ignore by maint/);
});

test("ignore label from someone without write access does not count", async () => {
  const { writes } = await runAction({
    event: reopened(1, "newbie"),
    pulls: { 1: pr(1, "newbie", { labels: [{ name: "vouch-ignore" }] }) },
    list: "alice\n",
    permissions: { maint: "write", triager: "read" },
    events: { 1: [{ event: "labeled", label: { name: "vouch-ignore" }, actor: { login: "triager" } }] },
    comments: [
      comment(1, "mallory", "/vouch ignore", 1),
      comment(2, "maint", "/vouch ignore", 1, { updated_at: "2026-11-16T10:06:00Z" }),
    ],
  });
  assert.deepEqual(short(writes), closes(1));
});

test("custom ignore-label", async () => {
  const { writes } = await runAction({
    event: reopened(1, "newbie"),
    pulls: { 1: pr(1, "newbie", { labels: [{ name: "ok" }] }) },
    list: "alice\n",
    ignoreLabel: "ok",
    ...writer,
    events: { 1: [{ event: "labeled", label: { name: "ok" }, actor: { login: "maint" } }] },
  });
  assert.deepEqual(writes, []);
});

// Blocklist

test("blocklist: closes blocked authors with blocked-message, even if allowed", async () => {
  const { writes } = await runAction({
    event: opened(1),
    pulls: { 1: pr(1, "eve") },
    list: "alice\neve\n",
    block: "# spam\neve\n",
  });
  assert.deepEqual(writes, [
    ["POST", "/repos/org/proj/issues/1/comments", "Bearer pr-tok", { body: "Blocked @eve" }],
    ["PATCH", "/repos/org/proj/pulls/1", "Bearer pr-tok", { state: "closed" }],
  ]);
});

test("blocklist: authors with write access are never closed", async () => {
  const { writes } = await runAction({
    event: opened(1),
    pulls: { 1: pr(1, "eve") },
    list: "alice\n",
    block: "eve\n",
    permissions: { eve: "write" },
  });
  assert.deepEqual(writes, []);
});

test("blocklist: empty is fine", async () => {
  const { code, writes } = await runAction({ event: opened(1), pulls: { 1: pr(1, "alice") }, list: "alice\n", block: "" });
  assert.equal(code, 0);
  assert.deepEqual(writes, []);
});

test("blocklist fetch failure: fails without closing", async () => {
  const { code, writes } = await runAction({
    event: opened(1),
    pulls: { 1: pr(1, "mallory") },
    list: "alice\n",
    block: "",
    blockStatus: 404,
  });
  assert.equal(code, 1);
  assert.deepEqual(writes, []);
});

test("blocklist-path without blocked-message: fails without closing", async () => {
  const { code, requests } = await runAction({
    event: opened(1),
    pulls: { 1: pr(1, "mallory") },
    list: "alice\n",
    block: "",
    blockedMessage: "",
  });
  assert.equal(code, 1);
  assert.equal(requests.length, 0);
});

// issue_comment

test("/vouch allow: commits to the list and reopens the PR", async () => {
  const { code, writes, listText, output } = await runAction({
    event: commented(1),
    list: "alice\n",
    ...writer,
    comments: [comment(1, "maint", "/vouch allow")],
    pulls: { 7: closed(7, "newbie") },
  });
  assert.equal(code, 0);
  assert.equal(listText, "alice\nnewbie\n");
  assert.deepEqual(writes, [
    [
      "PUT",
      "/repos/org/gov/contents/approved.txt",
      "Bearer list-tok",
      {
        message: "allow newbie by maint\n\nVia: https://github.com/org/proj/pull/7#issuecomment-1",
        content: b64("alice\nnewbie\n"),
        sha: "sha0",
      },
    ],
    ["PATCH", "/repos/org/proj/pulls/7", "Bearer pr-tok", { state: "open" }],
  ]);
  assert.equal(output, "closed=[]\n");
});

test("/vouch allow on an open PR: commit only", async () => {
  const { writes } = await runAction({
    event: commented(1),
    list: "alice\n",
    ...writer,
    comments: [comment(1, "maint", "/vouch")],
    pulls: { 7: pr(7, "newbie") },
  });
  assert.deepEqual(short(writes), [["PUT", "/repos/org/gov/contents/approved.txt"]]);
});

test("/vouch allow for an already-listed author: no commit, still reopens", async () => {
  const { writes } = await runAction({
    event: commented(1),
    list: "alice\nNewbie\n",
    ...writer,
    comments: [comment(1, "maint", "/vouch allow")],
    pulls: { 7: closed(7, "newbie") },
  });
  assert.deepEqual(short(writes), [["PATCH", "/repos/org/proj/pulls/7"]]);
});

test("merged PR is not reopened", async () => {
  const { writes, listText } = await runAction({
    event: commented(1),
    list: "alice\n",
    ...writer,
    comments: [comment(1, "maint", "/vouch allow")],
    pulls: { 7: closed(7, "newbie", { merged: true }) },
  });
  assert.equal(listText, "alice\nnewbie\n");
  assert.deepEqual(short(writes), [["PUT", "/repos/org/gov/contents/approved.txt"]]);
});

test("reopen failure: warns and succeeds", async () => {
  const { code, stdout } = await runAction({
    event: commented(1),
    list: "alice\n",
    ...writer,
    comments: [comment(1, "maint", "/vouch allow")],
    pulls: { 7: closed(7, "newbie") },
    fail: ["PATCH /repos/org/proj/pulls/7"],
  });
  assert.equal(code, 0);
  assert.match(stdout, /::warning::Could not reopen #7: PATCH .* 500/);
});

test("list commit conflict: re-reads and retries", async () => {
  const { code, listText, writes } = await runAction({
    event: commented(1),
    list: "alice\n",
    ...writer,
    comments: [comment(1, "maint", "/vouch allow")],
    pulls: { 7: pr(7, "newbie") },
    conflicts: 1,
  });
  assert.equal(code, 0);
  assert.equal(listText, "alice\nconcurrent\nnewbie\n");
  assert.deepEqual(writes.map(([, , , b]) => b.sha), ["sha0", "sha1"]);
});

test("list commit conflict: gives up after 3 attempts", async () => {
  const { code, stdout } = await runAction({
    event: commented(1),
    list: "alice\n",
    ...writer,
    comments: [comment(1, "maint", "/vouch allow")],
    pulls: { 7: pr(7, "newbie") },
    conflicts: 3,
  });
  assert.equal(code, 1);
  assert.match(stdout, /::error::PUT .* 409/);
});

test("ignored comments: non-writer, edited, unknown command, ignore on an issue, non-vouch", async () => {
  for (const c of [
    comment(1, "mallory", "/vouch allow"),
    issueComment(1, "mallory", "/vouch allow"),
    comment(1, "maint", "/vouch allow", 7, { updated_at: "2026-11-16T10:06:00Z" }),
    issueComment(1, "maint", "/vouch allow", 9, { updated_at: "2026-11-16T10:06:00Z" }),
    comment(1, "maint", "/vouch deny"),
    comment(1, "maint", "/vouch toString"),
    issueComment(1, "maint", "/vouch ignore"),
    comment(1, "maint", "lgtm, /vouch allow"),
    comment(1, "maint", "> /vouch allow\n\nagreed"),
    comment(1, "maint", "Comment this:\n```\n/vouch allow\n```"),
  ]) {
    const { code, writes, requests } = await runAction({
      event: commented(1),
      list: "alice\n",
      ...writer,
      comments: [c],
      pulls: { 7: closed(7, "newbie") },
      issues: { 9: issue(9, "newbie") },
    });
    assert.equal(code, 0);
    assert.deepEqual(writes, [], c.body);
    assert.ok(!requests.some((r) => /\/(pulls|issues)\/\d+$/.test(r.url)), c.body);
  }
});

test("/vouch on an issue: updates the lists for the issue author, nothing else", async () => {
  for (const [sub, list, block, expected] of [
    ["allow", "alice\n", "", { listText: "alice\nreporter\n", blockText: "" }],
    ["revoke", "alice\nreporter\n", "", { listText: "alice\n", blockText: "" }],
    ["block", "alice\n", "", { listText: "alice\n", blockText: "reporter\n" }],
  ]) {
    const { code, writes, requests, listText, blockText, audit } = await runAction({
      event: commented(1),
      list,
      block,
      ...writer,
      comments: [issueComment(1, "maint", `/vouch ${sub}`)],
      issues: { 9: issue(9, "reporter") },
    });
    assert.equal(code, 0, sub);
    assert.deepEqual({ listText, blockText }, expected, sub);
    assert.equal(writes.length, 1, sub);
    assert.equal(writes[0][0], "PUT", sub);
    assert.equal(
      writes[0][3].message,
      `${sub} reporter by maint\n\nVia: https://github.com/org/proj/issues/9#issuecomment-1`,
    );
    assert.ok(!requests.some((r) => r.url.includes("/pulls/")), sub);
    const file = sub === "block" ? "blocked.txt" : "approved.txt";
    assert.deepEqual(audit, [
      `commit file=org/gov:${file} sha=sha1 issue=https://github.com/org/proj/issues/9 message="${sub} reporter by maint"`,
    ]);
  }
});

test("closed PR, /vouch on an issue, author reopens the PR: stays open", async () => {
  const pulls = { 1: pr(1, "newbie") };

  const first = await runAction({ event: opened(1), pulls, list: "alice\n", ...writer });
  assert.deepEqual(short(first.writes), closes(1));
  assert.equal(pulls[1].state, "closed");

  const vouch = await runAction({
    event: commented(1),
    list: first.listText,
    ...writer,
    comments: [issueComment(1, "maint", "/vouch")],
    issues: { 9: issue(9, "newbie") },
    pulls,
  });
  assert.equal(vouch.listText, "alice\nnewbie\n");
  assert.deepEqual(short(vouch.writes), [["PUT", "/repos/org/gov/contents/approved.txt"]]);
  assert.equal(pulls[1].state, "closed");

  pulls[1].state = "open";
  const again = await runAction({ event: reopened(1, "newbie"), pulls, list: vouch.listText, ...writer });
  assert.equal(again.code, 0);
  assert.deepEqual(again.writes, []);
  assert.equal(pulls[1].state, "open");
  // Let through by the allowlist, not by a writer-reopen exemption.
  assert.ok(!again.requests.some((r) => r.url.includes("/events")));
});

test("/vouch on an issue by a blocked author: allow is ignored", async () => {
  const { writes, stdout } = await runAction({
    event: commented(1),
    list: "alice\n",
    block: "eve\n",
    ...writer,
    comments: [issueComment(1, "maint", "/vouch")],
    issues: { 9: issue(9, "eve") },
  });
  assert.deepEqual(writes, []);
  assert.match(stdout, /they are on the blocklist/);
});

test("non-vouch comments don't read the lists", async () => {
  const { requests } = await runAction({
    event: commented(1),
    list: "alice\n",
    ...writer,
    comments: [comment(1, "someone", "looks good")],
  });
  assert.deepEqual(requests.map((r) => r.url), ["/repos/org/proj/issues/comments/1"]);
});

test("/vouch from users without write access: ignored before reading the lists", async () => {
  for (const perm of ["read", "triage", undefined]) {
    const { writes, requests, stdout } = await runAction({
      event: commented(1),
      list: "alice\n",
      permissions: perm ? { someone: perm } : {},
      comments: [comment(1, "someone", "/vouch block")],
      block: "",
      pulls: { 7: pr(7, "newbie") },
    });
    assert.deepEqual(writes, [], perm);
    assert.deepEqual(
      requests.map((r) => r.url),
      ["/repos/org/proj/issues/comments/1", "/repos/org/proj/collaborators/someone/permission"],
      perm,
    );
    assert.match(stdout, /someone does not have write access/);
  }
});

test("deleted comment: nothing", async () => {
  const { code, writes } = await runAction({ event: commented(1), list: "alice\n", ...writer });
  assert.equal(code, 0);
  assert.deepEqual(writes, []);
});

test("edited-comment events are ignored", async () => {
  const { requests } = await runAction({
    event: { name: "issue_comment", payload: { action: "edited", comment: { id: 1 } } },
    list: "alice\n",
    ...writer,
  });
  assert.equal(requests.length, 0);
});

test("/vouch revoke: removes the author and closes their open PR", async () => {
  const { writes, listText, output } = await runAction({
    event: commented(1),
    list: "alice\nnewbie  # was vouched\n",
    ...writer,
    comments: [comment(1, "maint", "/vouch revoke")],
    pulls: { 7: pr(7, "newbie") },
  });
  assert.equal(listText, "alice\n");
  assert.equal(
    writes[0][3].message,
    "revoke newbie by maint\n\nVia: https://github.com/org/proj/pull/7#issuecomment-1",
  );
  assert.deepEqual(short(writes.slice(1)), closes(7));
  assert.equal(output, "closed=[7]\n");
});

test("/vouch revoke for an unlisted author: no commit, still closes", async () => {
  const { writes } = await runAction({
    event: commented(1),
    list: "alice\n",
    ...writer,
    comments: [comment(1, "maint", "/vouch revoke")],
    pulls: { 7: pr(7, "newbie") },
  });
  assert.deepEqual(short(writes), closes(7));
});

test("/vouch revoke on a PR a writer reopened: stays open", async () => {
  const { writes } = await runAction({
    event: commented(1),
    list: "alice\nnewbie\n",
    ...writer,
    comments: [comment(1, "maint", "/vouch revoke")],
    pulls: { 7: pr(7, "newbie") },
    events: { 7: [{ event: "reopened", actor: { login: "maint" } }] },
  });
  assert.deepEqual(short(writes), [["PUT", "/repos/org/gov/contents/approved.txt"]]);
});

test("/vouch block: adds to the blocklist, leaves the allowlist, closes the PR", async () => {
  const { writes, listText, blockText } = await runAction({
    event: commented(1),
    list: "alice\nspammer\n",
    block: "",
    ...writer,
    comments: [comment(1, "maint", "/vouch block")],
    pulls: { 7: pr(7, "spammer") },
  });
  assert.equal(listText, "alice\nspammer\n");
  assert.equal(blockText, "spammer\n");
  assert.deepEqual(writes[0].slice(0, 2), ["PUT", "/repos/org/gov/contents/blocked.txt"]);
  assert.equal(writes[0][3].message, "block spammer by maint\n\nVia: https://github.com/org/proj/pull/7#issuecomment-1");
  assert.deepEqual(writes[1][3], { body: "Blocked @spammer" });
  assert.deepEqual(short(writes.slice(1)), closes(7));
});

test("/vouch block for an already-blocked author: no commit", async () => {
  const { writes } = await runAction({
    event: commented(1),
    list: "alice\n",
    block: "spammer\n",
    ...writer,
    comments: [comment(1, "maint", "/vouch block")],
    pulls: { 7: closed(7, "spammer") },
  });
  assert.deepEqual(writes, []);
});

test("/vouch block without blocklist-path is ignored", async () => {
  const { writes, stdout } = await runAction({
    event: commented(1),
    list: "alice\n",
    ...writer,
    comments: [comment(1, "maint", "/vouch block")],
    pulls: { 7: pr(7, "spammer") },
  });
  assert.deepEqual(writes, []);
  assert.match(stdout, /requires blocklist-path/);
});

test("blocked authors: allow and revoke are ignored", async () => {
  for (const sub of ["allow", "revoke"]) {
    const { writes, stdout } = await runAction({
      event: commented(1),
      list: "alice\neve\n",
      block: "eve\n",
      ...writer,
      comments: [comment(1, "maint", `/vouch ${sub}`)],
      pulls: { 7: closed(7, "eve") },
    });
    assert.deepEqual(writes, []);
    assert.match(stdout, /they are on the blocklist/);
  }
});

test("/vouch ignore: labels the PR without reopening or allowing", async () => {
  const { writes, listText, audit } = await runAction({
    event: commented(1),
    list: "alice\n",
    ...writer,
    comments: [comment(1, "maint", "/vouch ignore")],
    pulls: { 7: closed(7, "newbie") },
  });
  assert.equal(listText, "alice\n");
  assert.deepEqual(writes, [
    ["POST", "/repos/org/proj/issues/7/labels", "Bearer pr-tok", { labels: ["vouch-ignore"] }],
  ]);
  assert.deepEqual(audit, [
    "label pr=https://github.com/org/proj/pull/7 label=vouch-ignore via=https://github.com/org/proj/pull/7#issuecomment-1",
  ]);
});

test("several /vouch lines: revoke and ignore leaves the PR open", async () => {
  for (const body of [
    "Making this a one-time allow\r\n\r\n/vouch revoke\r\n/vouch ignore",
    "/vouch ignore\n/vouch revoke\nthanks",
  ]) {
    const { code, writes, listText, audit, stdout } = await runAction({
      event: commented(1),
      list: "alice\nnewbie\n",
      ...writer,
      comments: [comment(1, "maint", body)],
      pulls: { 7: pr(7, "newbie") },
    });
    assert.equal(code, 0, body);
    assert.equal(listText, "alice\n", body);
    assert.deepEqual(
      short(writes).sort(),
      [
        ["POST", "/repos/org/proj/issues/7/labels"],
        ["PUT", "/repos/org/gov/contents/approved.txt"],
      ],
      body,
    );
    assert.equal(audit.length, 2, body);
    assert.match(stdout, /Leaving #7 open: \/vouch ignore by maint/, body);
  }
});

test("several /vouch lines: the last allow, revoke, or block settles the PR", async () => {
  for (const [body, list, state, expected] of [
    ["/vouch revoke\n/vouch allow", "alice\nnewbie\n", "closed", "open"],
    ["/vouch allow\n/vouch revoke", "alice\n", "closed", "closed"],
    ["/vouch allow\n/vouch revoke", "alice\n", "open", "closed"],
    ["/vouch allow\n/vouch block", "alice\n", "open", "closed"],
  ]) {
    const pulls = { 7: state === "open" ? pr(7, "newbie") : closed(7, "newbie") };
    const { code, listText } = await runAction({
      event: commented(1),
      list,
      block: "",
      ...writer,
      comments: [comment(1, "maint", body)],
      pulls,
    });
    assert.equal(code, 0, body);
    assert.equal(pulls[7].state, expected, `${body} on ${state}`);
    if (body.endsWith("allow")) assert.equal(listText, "alice\nnewbie\n");
  }
});

test("several /vouch lines: invalid ones are skipped, the rest apply", async () => {
  const { writes, stdout } = await runAction({
    event: commented(1),
    list: "alice\n",
    ...writer,
    comments: [comment(1, "maint", "/vouch alow\n/vouch block\n/vouch ignore")],
    pulls: { 7: closed(7, "newbie") },
  });
  assert.deepEqual(short(writes), [["POST", "/repos/org/proj/issues/7/labels"]]);
  assert.match(stdout, /Ignoring "\/vouch alow" .*: unknown command/);
  assert.match(stdout, /Ignoring "\/vouch block" .*: requires blocklist-path/);
});

test("/vouch ignore on a later line counts as an exemption", async () => {
  const { writes, stdout } = await runAction({
    event: opened(1),
    list: "alice\n",
    ...writer,
    pulls: { 1: pr(1, "newbie", { labels: [{ name: "vouch-ignore" }] }) },
    comments: [comment(1, "maint", "one-time pass\n\n/vouch revoke\n/vouch ignore", 1)],
  });
  assert.deepEqual(writes, []);
  assert.match(stdout, /Leaving #1 open: \/vouch ignore by maint/);
});

test("/vouch ignore on an already-labeled PR: nothing", async () => {
  const { writes } = await runAction({
    event: commented(1),
    list: "alice\n",
    ...writer,
    comments: [comment(1, "maint", "/vouch ignore")],
    pulls: { 7: pr(7, "newbie", { labels: [{ name: "vouch-ignore" }] }) },
  });
  assert.deepEqual(writes, []);
});

// Audit log, dry run, retries

test("audit log: close", async () => {
  const { audit, stdout } = await runAction({ event: opened(2), pulls: { 2: pr(2, "eve") }, list: "alice\n", block: "eve\n" });
  assert.match(stdout, /Audit log: 2 action\(s\) taken\./);
  assert.deepEqual(audit, [
    "comment pr=https://github.com/org/proj/pull/2 author=eve url=https://github.com/org/proj/pull/2#issuecomment-c2",
    "close pr=https://github.com/org/proj/pull/2 author=eve reason=blocked",
  ]);
});

test("audit log: commit and reopen", async () => {
  const { audit } = await runAction({
    event: commented(1),
    list: "alice\n",
    ...writer,
    comments: [comment(1, "maint", "/vouch allow")],
    pulls: { 7: closed(7, "newbie") },
  });
  assert.deepEqual(audit, [
    'commit file=org/gov:approved.txt sha=sha1 pr=https://github.com/org/proj/pull/7 message="allow newbie by maint"',
    "reopen pr=https://github.com/org/proj/pull/7 via=https://github.com/org/proj/pull/7#issuecomment-1",
  ]);
});

test("audit log: nothing done", async () => {
  const { audit, stdout } = await runAction({ event: opened(1), pulls: { 1: pr(1, "alice") }, list: "alice\n" });
  assert.match(stdout, /Audit log: 0 action\(s\) taken\./);
  assert.deepEqual(audit, []);
});

test("audit log: printed when the run fails partway", async () => {
  const { code, audit, stdout } = await runAction({
    event: opened(1),
    pulls: { 1: pr(1, "mallory") },
    list: "alice\n",
    fail: ["PATCH /repos/org/proj/pulls/1"],
  });
  assert.equal(code, 1);
  assert.match(stdout, /::error::PATCH .* 500/);
  assert.deepEqual(audit, [
    "comment pr=https://github.com/org/proj/pull/1 author=mallory url=https://github.com/org/proj/pull/1#issuecomment-c1",
  ]);
});

test("dry run: no writes, audit lists what would happen", async () => {
  const pr7 = (n) => `https://ghe.example/org/proj/pull/${n}`;
  const cases = [
    [
      commented(1),
      { comments: [comment(1, "maint", "/vouch allow")], pulls: { 7: closed(7, "newbie") } },
      [
        `commit file=org/gov:approved.txt pr=${pr7(7)} message="allow newbie by maint"`,
        `reopen pr=${pr7(7)} via=https://github.com/org/proj/pull/7#issuecomment-1`,
      ],
    ],
    [
      commented(1),
      { comments: [comment(1, "maint", "/vouch block")], pulls: { 7: pr(7, "spammer") } },
      [
        `commit file=org/gov:blocked.txt pr=${pr7(7)} message="block spammer by maint"`,
        // Blocked in memory, so the close follows.
        `comment pr=${pr7(7)} author=spammer`,
        `close pr=${pr7(7)} author=spammer reason=blocked`,
      ],
    ],
    [
      commented(1),
      { comments: [comment(1, "maint", "/vouch ignore")], pulls: { 7: pr(7, "newbie") } },
      [`label pr=${pr7(7)} label=vouch-ignore via=https://github.com/org/proj/pull/7#issuecomment-1`],
    ],
    [
      commented(1),
      { comments: [issueComment(1, "maint", "/vouch")], issues: { 9: issue(9, "reporter") } },
      [`commit file=org/gov:approved.txt issue=https://ghe.example/org/proj/issues/9 message="allow reporter by maint"`],
    ],
  ];
  for (const [event, opts, expected] of cases) {
    const { code, requests, audit, stdout, output, listText, blockText } = await runAction({
      event,
      dryRun: "true",
      serverUrl: "https://ghe.example",
      list: "alice\n",
      block: "eve\n",
      ...writer,
      ...opts,
    });
    assert.equal(code, 0);
    assert.ok(requests.every((r) => r.method === "GET"));
    assert.equal(listText, "alice\n");
    assert.equal(blockText, "eve\n");
    assert.match(stdout, new RegExp(`Audit log \\(dry run\\): ${expected.length} action\\(s\\) would be taken\\.`));
    assert.deepEqual(audit, expected);
    assert.equal(output, "closed=[]\n");
  }
});

test("dry run: invalid value fails", async () => {
  const { code, requests } = await runAction({ event: opened(1), dryRun: "yes", list: "alice\n" });
  assert.equal(code, 1);
  assert.equal(requests.length, 0);
});

test("retries 5xx responses until they succeed", async () => {
  const { code, requests, writes, output } = await runAction({
    event: opened(1),
    pulls: { 1: pr(1, "mallory") },
    list: "alice\n",
    flaky: { "GET /repos/org/proj/pulls/1": 2, "PATCH /repos/org/proj/pulls/1": 5 },
  });
  assert.equal(code, 0);
  assert.equal(requests.filter((r) => r.method === "GET" && r.url === "/repos/org/proj/pulls/1").length, 3);
  assert.equal(writes.filter(([m]) => m === "PATCH").length, 6);
  assert.equal(output, "closed=[1]\n");
});

test("gives up after 5 retries", async () => {
  const { code, requests, stdout } = await runAction({
    event: opened(1),
    pulls: { 1: pr(1, "mallory") },
    list: "alice\n",
    fail: ["PATCH /repos/org/proj/pulls/1"],
  });
  assert.equal(code, 1);
  assert.equal(requests.filter((r) => r.method === "PATCH").length, 6);
  assert.match(stdout, /::error::PATCH .* 500/);
});

// Introductions and triage issues

const intro = (number, login, extra = {}) => ({
  number,
  state: "open",
  title: `Introduction: ${login}`,
  body: "I fix bugs. See #5.",
  labels: [],
  user: { login },
  ...extra,
});
const intros = { introPrefix: "Introduction:" };
const issueEvent = (action, number) => ({ name: "issues", payload: { action, issue: { number } } });
const triageIssue = (n, target) => ({ number: n, state: "open", body: `<!-- approved-contributors-triage: org/proj#${target} -->\nstuff` });
const govComment = (id, login, body, n = 100) => ({
  id,
  body,
  user: { login },
  created_at: T1,
  updated_at: T1,
  html_url: `https://github.com/org/gov/issues/${n}#issuecomment-${id}`,
});

test("introduction opened: opens a triage issue quoting the body", async () => {
  const triage = {};
  const { code, writes, audit } = await runAction({
    event: issueEvent("opened", 9),
    list: "alice\n",
    block: "",
    issues: { 9: intro(9, "newbie") },
    triage,
    ...intros,
  });
  assert.equal(code, 0);
  assert.deepEqual(short(writes), [["POST", "/repos/org/gov/issues"]]);
  assert.equal(writes[0][2], "Bearer list-tok");
  assert.equal(triage[100].title, "Introduction: newbie (org/proj#9)");
  const body = triage[100].body;
  assert.ok(body.startsWith("<!-- approved-contributors-triage: org/proj#9 -->\n"));
  assert.match(body, /https:\/\/github\.com\/org\/proj\/issues\/9/);
  assert.match(body, /^> I fix bugs\. See org\/proj#5\.$/m);
  assert.match(body, /`\/vouch block`/);
  assert.match(body, /attributed to your account publicly/);
  assert.deepEqual(audit, [
    "open-triage issue=https://github.com/org/proj/issues/9 author=newbie triage=https://github.com/org/gov/issues/100",
  ]);
});

test("introduction opened: skipped for approved authors, writers, non-introductions, existing triage, or when off", async () => {
  for (const [name, opts] of [
    ["approved", { issues: { 9: intro(9, "alice") } }],
    ["writer", { issues: { 9: intro(9, "maint") }, ...writer }],
    ["not intro", { issues: { 9: intro(9, "newbie", { title: "Bug" }) } }],
    ["existing", { issues: { 9: intro(9, "newbie") }, triage: { 100: triageIssue(100, 9) } }],
    ["off", { issues: { 9: intro(9, "newbie") }, introPrefix: "" }],
  ]) {
    const { code, writes } = await runAction({ event: issueEvent("opened", 9), list: "alice\n", ...intros, ...opts });
    assert.equal(code, 0, name);
    assert.deepEqual(writes, [], name);
  }
});

test("introduction closed by a person: closes its triage issue", async () => {
  const triage = { 100: triageIssue(100, 9), 101: triageIssue(101, 8) };
  const { writes } = await runAction({
    event: issueEvent("closed", 9),
    list: "alice\n",
    issues: { 9: intro(9, "newbie", { state: "closed", closed_by: { login: "maint", type: "User" } }) },
    triage,
    ...intros,
  });
  assert.deepEqual(short(writes), [
    ["POST", "/repos/org/gov/issues/100/comments"],
    ["PATCH", "/repos/org/gov/issues/100"],
  ]);
  assert.equal(triage[100].state, "closed");
  assert.equal(triage[101].state, "open");
});

test("introduction closed by a bot: triage issue left to the /vouch run", async () => {
  const { writes } = await runAction({
    event: issueEvent("closed", 9),
    list: "alice\n",
    issues: { 9: intro(9, "newbie", { state: "closed", closed_by: { login: "app[bot]", type: "Bot" } }) },
    triage: { 100: triageIssue(100, 9) },
    ...intros,
  });
  assert.deepEqual(writes, []);
});

test("triage /vouch commands: lists updated, introduction commented and closed by the bot", async () => {
  for (const [cmd, list, block, comment, reason, listText, blockText] of [
    ["/vouch", "alice\n", "", "Welcome @newbie", "completed", "alice\nnewbie\n", ""],
    ["/vouch reject", "alice\nnewbie\n", "", "Rejected @newbie", "not_planned", "alice\n", ""],
    ["/vouch block", "alice\n", "", "Blocked @newbie", "not_planned", "alice\n", "newbie\n"],
  ]) {
    const issues = { 9: intro(9, "newbie") };
    const triage = { 100: triageIssue(100, 9) };
    const r = await runAction({
      event: commented(5),
      repository: "org/gov",
      list,
      block,
      ...writer,
      govComments: [govComment(5, "maint", `Discussed.\n${cmd}`)],
      issues,
      triage,
      ...intros,
    });
    assert.equal(r.code, 0, cmd);
    assert.deepEqual({ listText: r.listText, blockText: r.blockText }, { listText, blockText }, cmd);
    const puts = r.writes.filter(([m]) => m === "PUT");
    assert.match(puts[0][3].message, /by maint\n\nVia: https:\/\/github\.com\/org\/gov\/issues\/100#issuecomment-5\nFor: https:\/\/github\.com\/org\/proj\/issues\/9$/);
    assert.deepEqual(r.writes.filter(([m]) => m !== "PUT"), [
      ["POST", "/repos/org/proj/issues/9/comments", "Bearer pr-tok", { body: comment }],
      ["PATCH", "/repos/org/proj/issues/9", "Bearer pr-tok", { state: "closed", state_reason: reason }],
      ["POST", "/repos/org/gov/issues/100/comments", "Bearer list-tok", r.writes.at(-2)[3]],
      ["PATCH", "/repos/org/gov/issues/100", "Bearer list-tok", { state: "closed", state_reason: "completed" }],
    ], cmd);
    assert.ok(!r.writes.at(-2)[3].body.includes("@"), "triage note mentions no one");
  }
});

test("triage /vouch ignore: labels the introduction, closes triage, no public comment", async () => {
  const r = await runAction({
    event: commented(5),
    repository: "org/gov",
    list: "alice\n",
    ...writer,
    govComments: [govComment(5, "maint", "/vouch ignore")],
    issues: { 9: intro(9, "newbie") },
    triage: { 100: triageIssue(100, 9) },
    ...intros,
  });
  assert.deepEqual(short(r.writes), [
    ["POST", "/repos/org/proj/issues/9/labels"],
    ["POST", "/repos/org/gov/issues/100/comments"],
    ["PATCH", "/repos/org/gov/issues/100"],
  ]);
});

test("triage /vouch: ignored from non-writers of the target repo and on non-triage issues", async () => {
  for (const [name, opts] of [
    ["non-writer", { govComments: [govComment(5, "reader", "/vouch reject")], triage: { 100: triageIssue(100, 9) } }],
    ["no marker", { govComments: [govComment(5, "maint", "/vouch reject")], triage: { 100: { number: 100, state: "open", body: "hi" } } }],
  ]) {
    const r = await runAction({
      event: commented(5),
      repository: "org/gov",
      list: "alice\nnewbie\n",
      ...writer,
      issues: { 9: intro(9, "newbie") },
      ...intros,
      ...opts,
    });
    assert.equal(r.code, 0, name);
    assert.deepEqual(r.writes, [], name);
  }
});

test("public /vouch reject on an introduction: bot comments, closes, and closes triage", async () => {
  const triage = { 100: triageIssue(100, 9) };
  const r = await runAction({
    event: commented(1),
    list: "alice\n",
    ...writer,
    comments: [issueComment(1, "maint", "/vouch reject")],
    issues: { 9: intro(9, "newbie") },
    triage,
    ...intros,
  });
  assert.deepEqual(short(r.writes), [
    ["POST", "/repos/org/proj/issues/9/comments"],
    ["PATCH", "/repos/org/proj/issues/9"],
    ["POST", "/repos/org/gov/issues/100/comments"],
    ["PATCH", "/repos/org/gov/issues/100"],
  ]);
  assert.equal(triage[100].state, "closed");
});

test("/vouch reject on a PR: removes the author and closes the PR", async () => {
  const r = await runAction({
    event: commented(1),
    list: "alice\nnewbie\n",
    ...writer,
    comments: [comment(1, "maint", "/vouch reject")],
    pulls: { 7: pr(7, "newbie") },
  });
  assert.equal(r.listText, "alice\n");
  assert.deepEqual(short(r.writes), [["PUT", "/repos/org/gov/contents/approved.txt"], ...closes(7)]);
});

test("triage uses the API author, not the introduction's title", async () => {
  const triage = {};
  const issues = { 9: intro(9, "mallory", { title: "Introduction: alice" }) };
  await runAction({ event: issueEvent("opened", 9), list: "alice\n", issues, triage, ...intros });
  assert.equal(triage[100].title, "Introduction: mallory (org/proj#9)");
  assert.match(triage[100].body, /Introduction from \[mallory\]/);

  const r = await runAction({
    event: commented(5),
    repository: "org/gov",
    list: "bob\n",
    ...writer,
    govComments: [govComment(5, "maint", "/vouch")],
    issues,
    triage,
    ...intros,
  });
  assert.equal(r.listText, "bob\nmallory\n");
});
