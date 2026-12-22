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
//                served per PR or issue for GET /issues/:n/comments, and
//                comments the action posts are appended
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
  env: extraEnv = {},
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
        const state = url.searchParams.get("state") ?? "open";
        const listed = Object.values(triage).filter((t) => state === "all" || t.state === state);
        return res.writeHead(200, json).end(JSON.stringify(listed));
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
        const n = onPr[1];
        const mine = comments.filter((c) => c.html_url.includes(`/pull/${n}#`) || c.html_url.includes(`/issues/${n}#`));
        return res.writeHead(200, json).end(JSON.stringify(mine));
      }
      if (req.method === "POST" && onPr) {
        const n = onPr[1];
        const html_url = `https://github.com/org/proj/${pulls[n] ? "pull" : "issues"}/${n}#issuecomment-c${n}`;
        // Kept, so later runs sharing `comments` see what the bot posted.
        comments.push({
          ...JSON.parse(body),
          html_url,
          user: { login: "approved-contributors[bot]", type: "Bot" },
          created_at: new Date().toISOString(),
        });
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
    "INPUT_INTRODUCTION-ALLOWED-MESSAGE": repository === "org/gov" ? "Welcome @{author}" : "",
    "INPUT_INTRODUCTION-REJECTED-MESSAGE": repository === "org/gov" ? "Rejected @{author}" : "",
    "INPUT_INTRODUCTION-BLOCKED-MESSAGE": repository === "org/gov" ? "Intro blocked @{author}" : "",
    ...(serverUrl && { GITHUB_SERVER_URL: serverUrl }),
    ...extraEnv,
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

test("introduction closed by a person: closes its triage issue, citing the close event", async () => {
  const triage = { 100: triageIssue(100, 9), 101: triageIssue(101, 8) };
  const { writes, audit } = await runAction({
    event: issueEvent("closed", 9),
    list: "alice\n",
    issues: {
      9: intro(9, "newbie", { state: "closed", state_reason: "not_planned", closed_by: { login: "maint", type: "User" } }),
    },
    events: {
      9: [
        { id: 50, event: "closed", actor: { login: "other" } },
        { id: 51, event: "reopened", actor: { login: "other" } },
        { id: 55, event: "closed", actor: { login: "maint" } },
      ],
    },
    triage,
    ...intros,
  });
  assert.deepEqual(writes, [
    [
      "POST",
      "/repos/org/gov/issues/100/comments",
      "Bearer list-tok",
      { body: "org/proj#9 was closed by maint as not planned: https://github.com/org/proj/issues/9#event-55" },
    ],
    ["PATCH", "/repos/org/gov/issues/100", "Bearer list-tok", { state: "closed", state_reason: "completed" }],
  ]);
  assert.equal(triage[100].state, "closed");
  assert.equal(triage[101].state, "open");
  assert.deepEqual(audit, ["close-triage triage=https://github.com/org/gov/issues/100"]);
});

test("introduction closed, event not listed yet: cites the issue and closed_by", async () => {
  const { writes } = await runAction({
    event: issueEvent("closed", 9),
    list: "alice\n",
    issues: { 9: intro(9, "newbie", { state: "closed", closed_by: { login: "maint", type: "User" } }) },
    triage: { 100: triageIssue(100, 9) },
    ...intros,
  });
  assert.equal(writes[0][3].body, "org/proj#9 was closed by maint: https://github.com/org/proj/issues/9");
});

test("introduction reopened: reopens its latest triage issue, citing the reopen event", async () => {
  const triage = { 100: { ...triageIssue(100, 9), state: "closed" } };
  const { writes, audit } = await runAction({
    event: issueEvent("reopened", 9),
    list: "alice\n",
    issues: { 9: intro(9, "newbie") },
    events: { 9: [{ id: 55, event: "closed", actor: { login: "maint" } }, { id: 77, event: "reopened", actor: { login: "maint" } }] },
    triage,
    ...intros,
  });
  assert.deepEqual(writes, [
    [
      "POST",
      "/repos/org/gov/issues/100/comments",
      "Bearer list-tok",
      { body: "org/proj#9 was reopened by maint: https://github.com/org/proj/issues/9#event-77" },
    ],
    ["PATCH", "/repos/org/gov/issues/100", "Bearer list-tok", { state: "open" }],
  ]);
  assert.equal(triage[100].state, "open");
  assert.deepEqual(audit, ["reopen-triage triage=https://github.com/org/gov/issues/100"]);
});

test("introduction reopened without a triage issue: opens one, unless the author is approved", async () => {
  const triage = {};
  const r = await runAction({
    event: issueEvent("reopened", 9),
    list: "alice\n",
    issues: { 9: intro(9, "newbie") },
    triage,
    ...intros,
  });
  assert.deepEqual(short(r.writes), [["POST", "/repos/org/gov/issues"]]);
  assert.equal(triage[100].title, "Introduction: newbie (org/proj#9)");

  const approved = await runAction({
    event: issueEvent("reopened", 9),
    list: "alice\n",
    issues: { 9: intro(9, "alice") },
    ...intros,
  });
  assert.deepEqual(approved.writes, []);
});

test("introduction reopened: nothing if its triage issue is open, or it isn't an introduction", async () => {
  for (const [name, issue] of [
    ["already open", intro(9, "newbie")],
    ["not intro", intro(9, "newbie", { title: "Bug" })],
    ["closed again", intro(9, "newbie", { state: "closed" })],
  ]) {
    const { code, writes } = await runAction({
      event: issueEvent("reopened", 9),
      list: "alice\n",
      issues: { 9: issue },
      triage: { 100: triageIssue(100, 9) },
      ...intros,
    });
    assert.equal(code, 0, name);
    assert.deepEqual(writes, [], name);
  }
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
    ["/vouch block", "alice\n", "", "Intro blocked @newbie", "not_planned", "alice\n", "newbie\n"],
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

test("public /vouch on an introduction: forwarded to the permissions repo, nothing else", async () => {
  const r = await runAction({
    event: commented(1),
    list: "alice\n",
    ...writer,
    comments: [issueComment(1, "maint", "/vouch reject")],
    issues: { 9: intro(9, "newbie") },
    triage: { 100: triageIssue(100, 9) },
    ...intros,
  });
  assert.equal(r.code, 0);
  assert.deepEqual(r.writes, [
    [
      "POST",
      "/repos/org/gov/dispatches",
      "Bearer list-tok",
      { event_type: "approved-contributors-vouch", client_payload: { repository: "org/proj", comment_id: 1 } },
    ],
  ]);
  assert.ok(!r.requests.some((q) => q.url.includes("/contents/")), "lists not read");
  assert.deepEqual(r.audit, [
    "forward issue=https://github.com/org/proj/issues/9 via=https://github.com/org/proj/issues/9#issuecomment-1 to=org/gov",
  ]);
});

test("public /vouch on an introduction from a non-writer: not forwarded", async () => {
  const r = await runAction({
    event: commented(1),
    list: "alice\n",
    ...writer,
    comments: [issueComment(1, "mallory", "/vouch")],
    issues: { 9: intro(9, "newbie") },
    ...intros,
  });
  assert.deepEqual(r.writes, []);
});

const forwardedEvent = (client_payload) => ({
  name: "repository_dispatch",
  payload: { action: "approved-contributors-vouch", client_payload },
});

test("forwarded /vouch: carried out on the introduction by the permissions repo", async () => {
  const triage = { 100: triageIssue(100, 9) };
  const r = await runAction({
    event: forwardedEvent({ repository: "org/proj", comment_id: 1 }),
    repository: "org/gov",
    list: "alice\nnewbie\n",
    ...writer,
    comments: [issueComment(1, "maint", "/vouch reject")],
    issues: { 9: intro(9, "newbie") },
    triage,
    ...intros,
  });
  assert.equal(r.code, 0);
  assert.equal(r.listText, "alice\n");
  assert.equal(r.requests[0].url, "/repos/org/proj/issues/comments/1");
  const put = r.writes.find(([m]) => m === "PUT");
  assert.equal(put[3].message, "reject newbie by maint\n\nVia: https://github.com/org/proj/issues/9#issuecomment-1");
  assert.deepEqual(r.writes.filter(([m]) => m !== "PUT").slice(0, 2), [
    ["POST", "/repos/org/proj/issues/9/comments", "Bearer pr-tok", { body: "Rejected @newbie" }],
    ["PATCH", "/repos/org/proj/issues/9", "Bearer pr-tok", { state: "closed", state_reason: "not_planned" }],
  ]);
  const note = r.writes.find(([m, u]) => m === "POST" && u === "/repos/org/gov/issues/100/comments");
  assert.equal(
    note[3].body,
    "`/vouch reject` for newbie by maint, carried out on https://github.com/org/proj/issues/9.\n\n" +
      "Via: https://github.com/org/proj/issues/9#issuecomment-1",
  );
  assert.equal(triage[100].state, "closed");
});

test("forwarded /vouch: ignored for non-writers and non-introductions", async () => {
  for (const [name, c, issues] of [
    ["non-writer", issueComment(1, "mallory", "/vouch reject"), { 9: intro(9, "newbie") }],
    ["not intro", issueComment(1, "maint", "/vouch reject"), { 9: intro(9, "newbie", { title: "Bug" }) }],
  ]) {
    const r = await runAction({
      event: forwardedEvent({ repository: "org/proj", comment_id: 1 }),
      repository: "org/gov",
      list: "alice\nnewbie\n",
      ...writer,
      comments: [c],
      issues,
      ...intros,
    });
    assert.equal(r.code, 0, name);
    assert.deepEqual(r.writes, [], name);
  }
});

test("forwarded /vouch: malformed payload fails", async () => {
  for (const payload of [{ repository: "nope", comment_id: 1 }, { repository: "org/proj", comment_id: "1/../x" }]) {
    const r = await runAction({
      event: forwardedEvent(payload),
      repository: "org/gov",
      list: "alice\n",
      ...writer,
      ...intros,
    });
    assert.equal(r.code, 1, JSON.stringify(payload));
    assert.deepEqual(r.writes, []);
  }
});

test("inputs: each message is required only where it is used, and warned about elsewhere", async () => {
  const gov = { event: commented(5), repository: "org/gov", list: "alice\n", ...intros };
  let r = await runAction({ ...gov, introPrefix: "" });
  assert.equal(r.code, 1);
  assert.match(r.stdout, /introduction-prefix is required/);

  r = await runAction({ ...gov, env: { "INPUT_INTRODUCTION-ALLOWED-MESSAGE": "" } });
  assert.equal(r.code, 1);
  assert.match(r.stdout, /introduction-allowed-message/);

  r = await runAction({ ...gov, block: "", env: { "INPUT_INTRODUCTION-BLOCKED-MESSAGE": "" } });
  assert.equal(r.code, 1);
  assert.match(r.stdout, /introduction-blocked-message/);

  r = await runAction({ ...gov, env: { INPUT_MESSAGE: "", "INPUT_BLOCKED-MESSAGE": "" } });
  assert.doesNotMatch(r.stdout, /::warning::|::error::/);
  r = await runAction(gov);
  assert.match(r.stdout, /::warning::Input message is ignored: only used outside org\/gov/);

  r = await runAction({ event: opened(1), pulls: { 1: pr(1, "alice") }, list: "alice\n", env: { INPUT_MESSAGE: "" } });
  assert.equal(r.code, 1);
  assert.match(r.stdout, /Input required and not supplied: message/);

  r = await runAction({
    event: opened(1),
    pulls: { 1: pr(1, "alice") },
    list: "alice\n",
    env: { "INPUT_INTRODUCTION-REJECTED-MESSAGE": "x" },
  });
  assert.equal(r.code, 0);
  assert.match(r.stdout, /::warning::Input introduction-rejected-message is ignored: only used in org\/gov/);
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

// Scenarios: /vouch block on an introduction, end to end across runs. Runs in
// org/gov are configured like examples/triage.yml: one token, and no pull
// request messages.
const permsRepoRun = {
  repository: "org/gov",
  permissionsToken: "",
  env: { INPUT_MESSAGE: "", "INPUT_BLOCKED-MESSAGE": "" },
};
const outline = (writes) => writes.map(([m, u, a, b]) => [m, u, a, m === "PUT" ? b.message : b]);
const closedByBot = { login: "approved-contributors[bot]", type: "Bot" };
const introUrl = "https://github.com/org/proj/issues/9";

test("scenario: /vouch block commented on the introduction", async () => {
  const issues = { 9: intro(9, "newbie") };
  const triage = { 100: triageIssue(100, 9) };
  const vouch = issueComment(1, "maint", "Not a fit for this project.\n\n/vouch block");
  const shared = { ...writer, ...intros, issues, triage, comments: [vouch], list: "alice\n" };

  // The protected repo's run only forwards the comment's ID.
  const fwd = await runAction({ ...shared, event: commented(1), block: "" });
  assert.equal(fwd.code, 0);
  assert.equal(fwd.writes.length, 1);
  const [method, url, auth, dispatched] = fwd.writes[0];
  assert.deepEqual([method, url, auth], ["POST", "/repos/org/gov/dispatches", "Bearer list-tok"]);
  assert.deepEqual(dispatched, {
    event_type: "approved-contributors-vouch",
    client_payload: { repository: "org/proj", comment_id: 1 },
  });
  assert.ok(!fwd.requests.some((q) => q.url.includes("/contents/")), "lists untouched");
  assert.equal(issues[9].state, "open");

  // The permissions repo's run receives exactly that dispatch and carries it out.
  const run = await runAction({
    ...shared,
    ...permsRepoRun,
    event: {
      name: "repository_dispatch",
      payload: { action: dispatched.event_type, client_payload: dispatched.client_payload },
    },
    block: "",
  });
  assert.equal(run.code, 0);
  assert.doesNotMatch(run.stdout, /::warning::/);
  assert.equal(run.listText, "alice\n");
  assert.equal(run.blockText, "newbie\n");
  const via = `${introUrl}#issuecomment-1`;
  assert.deepEqual(outline(run.writes), [
    ["PUT", "/repos/org/gov/contents/blocked.txt", "Bearer pr-tok", `block newbie by maint\n\nVia: ${via}`],
    ["POST", "/repos/org/proj/issues/9/comments", "Bearer pr-tok", { body: "Intro blocked @newbie" }],
    ["PATCH", "/repos/org/proj/issues/9", "Bearer pr-tok", { state: "closed", state_reason: "not_planned" }],
    [
      "POST",
      "/repos/org/gov/issues/100/comments",
      "Bearer pr-tok",
      { body: `\`/vouch block\` for newbie by maint, carried out on ${introUrl}.\n\nVia: ${via}` },
    ],
    ["PATCH", "/repos/org/gov/issues/100", "Bearer pr-tok", { state: "closed", state_reason: "completed" }],
  ]);
  assert.deepEqual(
    run.audit.map((a) => a.split(" ")[0]),
    ["commit", "comment", "close", "close-triage"],
  );
  assert.ok(!run.requests.some((q) => q.url.includes("/pulls")), "their open PRs untouched");
  assert.equal(issues[9].state, "closed");
  assert.equal(triage[100].state, "closed");

  // GitHub records the bot as the closer, so the protected repo's
  // issues.closed run leaves the triage issue alone.
  issues[9].closed_by = closedByBot;
  const closed = await runAction({ ...shared, event: issueEvent("closed", 9), block: run.blockText });
  assert.equal(closed.code, 0);
  assert.deepEqual(closed.writes, []);

  // Their next PR is closed with the pull request blocked-message.
  const next = await runAction({ event: opened(3), pulls: { 3: pr(3, "newbie") }, list: "alice\n", block: run.blockText });
  assert.deepEqual(outline(next.writes), [
    ["POST", "/repos/org/proj/issues/3/comments", "Bearer pr-tok", { body: "Blocked @newbie" }],
    ["PATCH", "/repos/org/proj/pulls/3", "Bearer pr-tok", { state: "closed" }],
  ]);
});

test("scenario: /vouch block on an introduction is not forwarded if edited or from a non-writer", async () => {
  for (const [name, c] of [
    ["non-writer", issueComment(1, "mallory", "/vouch block")],
    ["edited", issueComment(1, "maint", "/vouch block", 9, { updated_at: "2026-11-16T10:06:00Z" })],
  ]) {
    const r = await runAction({
      ...writer,
      ...intros,
      event: commented(1),
      list: "alice\n",
      block: "",
      comments: [c],
      issues: { 9: intro(9, "newbie") },
    });
    assert.equal(r.code, 0, name);
    assert.deepEqual(r.writes, [], name);
  }
});

test("scenario: /vouch block on an ordinary issue is applied in place, not forwarded", async () => {
  const issues = { 9: intro(9, "newbie", { title: "Bug in the frobnicator" }) };
  const r = await runAction({
    ...writer,
    ...intros,
    event: commented(1),
    list: "alice\n",
    block: "",
    comments: [issueComment(1, "maint", "/vouch block")],
    issues,
  });
  assert.equal(r.code, 0);
  assert.equal(r.blockText, "newbie\n");
  assert.deepEqual(short(r.writes), [["PUT", "/repos/org/gov/contents/blocked.txt"]]);
  assert.equal(issues[9].state, "open");
});

test("scenario: /vouch block commented on the triage issue", async () => {
  const issues = { 9: intro(9, "newbie") };
  const triage = { 100: triageIssue(100, 9) };
  const run = await runAction({
    ...writer,
    ...intros,
    ...permsRepoRun,
    event: commented(5),
    list: "alice\n",
    block: "",
    issues,
    triage,
    govComments: [govComment(5, "maint", "Spam account.\n\n/vouch block")],
  });
  assert.equal(run.code, 0);
  assert.doesNotMatch(run.stdout, /::warning::/);
  // The comment and triage issue come from the permissions repo; write access
  // is checked on the introduction's repository.
  assert.deepEqual(
    run.requests.slice(0, 3).map((q) => q.url),
    [
      "/repos/org/gov/issues/comments/5",
      "/repos/org/gov/issues/100",
      "/repos/org/proj/collaborators/maint/permission",
    ],
  );
  assert.equal(run.listText, "alice\n");
  assert.equal(run.blockText, "newbie\n");
  const via = "https://github.com/org/gov/issues/100#issuecomment-5";
  assert.deepEqual(outline(run.writes), [
    ["PUT", "/repos/org/gov/contents/blocked.txt", "Bearer pr-tok", `block newbie by maint\n\nVia: ${via}\nFor: ${introUrl}`],
    ["POST", "/repos/org/proj/issues/9/comments", "Bearer pr-tok", { body: "Intro blocked @newbie" }],
    ["PATCH", "/repos/org/proj/issues/9", "Bearer pr-tok", { state: "closed", state_reason: "not_planned" }],
    [
      "POST",
      "/repos/org/gov/issues/100/comments",
      "Bearer pr-tok",
      { body: `\`/vouch block\` for newbie by maint, carried out on ${introUrl}.\n\nVia: ${via}` },
    ],
    ["PATCH", "/repos/org/gov/issues/100", "Bearer pr-tok", { state: "closed", state_reason: "completed" }],
  ]);
  // Nothing written to the introduction's repository names the maintainer,
  // repeats their comment, or points at the permissions repo.
  for (const [, u, , b] of run.writes.filter(([, u]) => u.startsWith("/repos/org/proj/"))) {
    assert.doesNotMatch(JSON.stringify(b), /maint|Spam|org\/gov/, u);
  }
  assert.ok(!run.requests.some((q) => q.url.includes("/pulls")), "their open PRs untouched");

  issues[9].closed_by = closedByBot;
  const closed = await runAction({
    ...writer,
    ...intros,
    event: issueEvent("closed", 9),
    list: "alice\n",
    block: run.blockText,
    issues,
    triage,
  });
  assert.equal(closed.code, 0);
  assert.deepEqual(closed.writes, []);
});

test("scenario: triage /vouch block for an already-blocked author: no commit, still carried out", async () => {
  const issues = { 9: intro(9, "newbie") };
  const triage = { 100: triageIssue(100, 9) };
  const r = await runAction({
    ...writer,
    ...intros,
    ...permsRepoRun,
    event: commented(5),
    list: "alice\n",
    block: "newbie\n",
    issues,
    triage,
    govComments: [govComment(5, "maint", "/vouch block")],
  });
  assert.equal(r.code, 0);
  assert.deepEqual(short(r.writes), [
    ["POST", "/repos/org/proj/issues/9/comments"],
    ["PATCH", "/repos/org/proj/issues/9"],
    ["POST", "/repos/org/gov/issues/100/comments"],
    ["PATCH", "/repos/org/gov/issues/100"],
  ]);
});

test("scenario: triage /vouch block that fails partway leaves triage open; a rerun finishes without a second commit", async () => {
  const issues = { 9: intro(9, "newbie") };
  const triage = { 100: triageIssue(100, 9) };
  const base = {
    ...writer,
    ...intros,
    ...permsRepoRun,
    event: commented(5),
    list: "alice\n",
    issues,
    triage,
    govComments: [govComment(5, "maint", "/vouch block")],
  };
  const failed = await runAction({ ...base, block: "", fail: ["POST /repos/org/proj/issues/9/comments"] });
  assert.equal(failed.code, 1);
  assert.equal(failed.blockText, "newbie\n");
  assert.equal(issues[9].state, "open");
  assert.equal(triage[100].state, "open");

  const rerun = await runAction({ ...base, block: failed.blockText });
  assert.equal(rerun.code, 0);
  assert.deepEqual(short(rerun.writes), [
    ["POST", "/repos/org/proj/issues/9/comments"],
    ["PATCH", "/repos/org/proj/issues/9"],
    ["POST", "/repos/org/gov/issues/100/comments"],
    ["PATCH", "/repos/org/gov/issues/100"],
  ]);
  assert.equal(issues[9].state, "closed");
  assert.equal(triage[100].state, "closed");
});

test("scenario: ignored triage /vouch block posts nothing anywhere", async () => {
  for (const [name, opts] of [
    ["no write access to the introduction's repo", { permissions: { maint: "read" } }],
    ["edited", { govComments: [{ ...govComment(5, "maint", "/vouch block"), updated_at: "2026-11-16T10:06:00Z" }] }],
  ]) {
    const triage = { 100: triageIssue(100, 9) };
    const r = await runAction({
      ...writer,
      ...intros,
      ...permsRepoRun,
      event: commented(5),
      list: "alice\n",
      block: "",
      issues: { 9: intro(9, "newbie") },
      triage,
      govComments: [govComment(5, "maint", "/vouch block")],
      ...opts,
    });
    assert.equal(r.code, 0, name);
    assert.deepEqual(r.writes, [], name);
    assert.equal(triage[100].state, "open", name);
  }
});

test("scenario: triage /vouch block on a retitled introduction only changes the blocklist", async () => {
  const issues = { 9: intro(9, "newbie", { title: "Retitled" }) };
  const triage = { 100: triageIssue(100, 9) };
  const r = await runAction({
    ...writer,
    ...intros,
    ...permsRepoRun,
    event: commented(5),
    list: "alice\n",
    block: "",
    issues,
    triage,
    govComments: [govComment(5, "maint", "/vouch block")],
  });
  assert.equal(r.code, 0);
  assert.equal(r.blockText, "newbie\n");
  assert.deepEqual(short(r.writes), [["PUT", "/repos/org/gov/contents/blocked.txt"]]);
  assert.equal(issues[9].state, "open");
  assert.equal(triage[100].state, "open");
});

// Carries out a /vouch comment on introduction #9 the way it arrives in
// production: commented on #9 and forwarded by the protected repo's run, or
// commented on triage issue #100. Returns the permissions repo's run.
async function vouchOnIntroduction(where, body, { list, block = "", issues, triage }) {
  const shared = { ...writer, ...intros, list, block, issues, triage };
  if (where === "introduction") {
    const c = issueComment(1, "maint", body);
    const fwd = await runAction({ ...shared, event: commented(1), comments: [c] });
    assert.deepEqual(short(fwd.writes), [["POST", "/repos/org/gov/dispatches"]]);
    const { event_type, client_payload } = fwd.writes[0][3];
    const run = await runAction({
      ...shared,
      ...permsRepoRun,
      event: { name: "repository_dispatch", payload: { action: event_type, client_payload } },
      comments: [c],
    });
    return { run, via: `${introUrl}#issuecomment-1`, forLine: "" };
  }
  const run = await runAction({
    ...shared,
    ...permsRepoRun,
    event: commented(5),
    govComments: [govComment(5, "maint", body)],
  });
  return { run, via: "https://github.com/org/gov/issues/100#issuecomment-5", forLine: `\nFor: ${introUrl}` };
}

const introOutcomes = [
  // [comment, allowlist before, allowlist after, list commit, public comment, close reason, triage note's command, next PR closed]
  ["/vouch", "alice\n", "alice\nnewbie\n", "allow", "Welcome @newbie", "completed", "allow", false],
  ["/vouch allow", "alice\n", "alice\nnewbie\n", "allow", "Welcome @newbie", "completed", "allow", false],
  ["/vouch reject", "alice\nnewbie\n", "alice\n", "reject", "Rejected @newbie", "not_planned", "reject", true],
  ["/vouch ignore", "alice\n", "alice\n", null, null, null, "ignore", true],
];

for (const where of ["introduction", "triage"]) {
  for (const [body, list, listAfter, commit, comment, reason, settled, nextClosed] of introOutcomes) {
    test(`scenario: ${body} commented on the ${where} issue`, async () => {
      const issues = { 9: intro(9, "newbie") };
      const triage = { 100: triageIssue(100, 9) };
      const { run, via, forLine } = await vouchOnIntroduction(where, `Discussed.\n\n${body}`, { list, issues, triage });
      assert.equal(run.code, 0);
      assert.doesNotMatch(run.stdout, /::warning::/);
      assert.equal(run.listText, listAfter);
      assert.equal(run.blockText, "");
      assert.deepEqual(outline(run.writes), [
        ...(commit
          ? [["PUT", "/repos/org/gov/contents/approved.txt", "Bearer pr-tok", `${commit} newbie by maint\n\nVia: ${via}${forLine}`]]
          : []),
        ...(comment
          ? [
              ["POST", "/repos/org/proj/issues/9/comments", "Bearer pr-tok", { body: comment }],
              ["PATCH", "/repos/org/proj/issues/9", "Bearer pr-tok", { state: "closed", state_reason: reason }],
            ]
          : [["POST", "/repos/org/proj/issues/9/labels", "Bearer pr-tok", { labels: ["vouch-ignore"] }]]),
        [
          "POST",
          "/repos/org/gov/issues/100/comments",
          "Bearer pr-tok",
          { body: `\`/vouch ${settled}\` for newbie by maint, carried out on ${introUrl}.\n\nVia: ${via}` },
        ],
        ["PATCH", "/repos/org/gov/issues/100", "Bearer pr-tok", { state: "closed", state_reason: "completed" }],
      ]);
      if (where === "triage") {
        for (const [, u, , b] of run.writes.filter(([, u]) => u.startsWith("/repos/org/proj/"))) {
          assert.doesNotMatch(JSON.stringify(b), /maint|Discussed|org\/gov/, u);
        }
      }
      assert.equal(triage[100].state, "closed");
      assert.equal(issues[9].state, comment ? "closed" : "open");

      if (comment) {
        issues[9].closed_by = closedByBot;
        const closed = await runAction({ ...writer, ...intros, event: issueEvent("closed", 9), list: listAfter, block: "", issues, triage });
        assert.equal(closed.code, 0);
        assert.deepEqual(closed.writes, []);
      }

      const next = await runAction({ event: opened(3), pulls: { 3: pr(3, "newbie") }, list: listAfter, block: "" });
      assert.deepEqual(short(next.writes), nextClosed ? closes(3) : []);
      if (nextClosed) assert.equal(next.writes[0][3].body, "Sorry @newbie");
    });
  }
}

test("scenario: a rerun after failing to close the introduction doesn't post the message twice", async () => {
  const issues = { 9: intro(9, "newbie") };
  const triage = { 100: triageIssue(100, 9) };
  const comments = [];
  const base = {
    ...writer,
    ...intros,
    ...permsRepoRun,
    event: commented(5),
    list: "alice\nnewbie\n",
    block: "",
    issues,
    triage,
    comments,
    govComments: [govComment(5, "maint", "/vouch reject")],
  };
  const failed = await runAction({ ...base, fail: ["PATCH /repos/org/proj/issues/9"] });
  assert.equal(failed.code, 1);
  assert.equal(failed.listText, "alice\n");
  assert.deepEqual(comments.map((c) => c.body), ["Rejected @newbie"]);
  assert.equal(issues[9].state, "open");
  assert.equal(triage[100].state, "open");

  const rerun = await runAction({ ...base, list: failed.listText });
  assert.equal(rerun.code, 0);
  assert.deepEqual(short(rerun.writes), [
    ["PATCH", "/repos/org/proj/issues/9"],
    ["POST", "/repos/org/gov/issues/100/comments"],
    ["PATCH", "/repos/org/gov/issues/100"],
  ]);
  assert.match(rerun.stdout, /Not posting the message again: https:\/\/github\.com\/org\/proj\/issues\/9#issuecomment-c9 already has it/);
  assert.deepEqual(comments.map((c) => c.body), ["Rejected @newbie"]);
  assert.equal(issues[9].state, "closed");
  assert.equal(triage[100].state, "closed");
});

test("scenario: deciding again after the introduction is reopened posts the message again", async () => {
  const earlierBot = {
    id: 40,
    body: "Rejected @newbie",
    user: { login: "approved-contributors[bot]", type: "Bot" },
    created_at: T0,
    html_url: "https://github.com/org/proj/issues/9#issuecomment-40",
  };
  const sameTextByPerson = {
    ...earlierBot,
    id: 41,
    user: { login: "someone", type: "User" },
    created_at: "2026-11-16T10:10:00Z",
    html_url: "https://github.com/org/proj/issues/9#issuecomment-41",
  };
  const comments = [earlierBot, sameTextByPerson];
  const triage = { 100: triageIssue(100, 9) };
  const r = await runAction({
    ...writer,
    ...intros,
    ...permsRepoRun,
    event: commented(5),
    list: "alice\n",
    block: "",
    issues: { 9: intro(9, "newbie") },
    events: { 9: [{ id: 55, event: "closed", created_at: T0 }, { id: 77, event: "reopened", created_at: T1 }] },
    triage,
    comments,
    govComments: [govComment(5, "maint", "/vouch reject")],
  });
  assert.equal(r.code, 0);
  assert.deepEqual(short(r.writes), [
    ["POST", "/repos/org/proj/issues/9/comments"],
    ["PATCH", "/repos/org/proj/issues/9"],
    ["POST", "/repos/org/gov/issues/100/comments"],
    ["PATCH", "/repos/org/gov/issues/100"],
  ]);
  assert.equal(comments.filter((c) => c.body === "Rejected @newbie").length, 3);
});
