// Format: one GitHub login per line. Blank lines and `#` comments are
// ignored; a leading `@` is optional. Logins are case-insensitive.
export function parseList(text) {
  const logins = new Set();
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/#.*$/, "").trim();
    if (!line) continue;
    logins.add(line.replace(/^@/, "").toLowerCase());
  }
  return logins;
}

export function isApproved(logins, author) {
  return logins.has(author.toLowerCase());
}

// Lines that must keep their own line: blank, indented (code), lists,
// headings, quotes, tables, fences, and rules.
const STANDALONE = /^(\s*$|\s|[-*+>#|]|\d+[.)]\s|```|~~~)/;

// GitHub renders every newline in a comment as a line break, so lines
// hard-wrapped in YAML are joined back into flowing paragraphs.
export function unwrap(text) {
  const out = [];
  let fenced = false;
  for (const line of text.replace(/\r\n/g, "\n").split("\n")) {
    const fence = /^(```|~~~)/.test(line);
    const prev = out.length ? out[out.length - 1] : null;
    if (!fenced && !fence && prev !== null && !STANDALONE.test(prev) && !STANDALONE.test(line)) {
      out[out.length - 1] = `${prev} ${line.trim()}`;
    } else {
      out.push(line);
    }
    if (fence) fenced = !fenced;
  }
  return out.join("\n");
}

export function renderMessage(template, author) {
  return unwrap(template).replaceAll("{author}", author);
}

export function appendLogin(text, login) {
  return `${text}${text === "" || text.endsWith("\n") ? "" : "\n"}${login}\n`;
}

// Drops every line naming `login`, keeping all other lines byte-for-byte.
export function removeLogin(text, login) {
  const target = login.toLowerCase();
  return text
    .split(/(?<=\n)/)
    .filter((line) => !parseList(line).has(target))
    .join("");
}

// Returns the subcommands of every line that starts with `/vouch`, in order,
// skipping fenced code blocks. A bare `/vouch` means "allow".
export function parseVouch(body) {
  const commands = [];
  let fenced = false;
  for (const raw of body.split(/\r?\n/)) {
    const line = raw.trim();
    if (/^(```|~~~)/.test(line)) fenced = !fenced;
    if (fenced) continue;
    const [command, sub = "allow"] = line.split(/\s+/);
    if (command === "/vouch") commands.push(sub);
  }
  return commands;
}

// Parses "owner/repo".
export function parsePair(value, inputName) {
  const m = /^([\w.-]+)\/([\w.-]+)$/.exec(value);
  if (!m) throw new Error(`${inputName} must be "owner/name", got "${value}"`);
  return [m[1], m[2]];
}

export function contentsUrl(apiUrl, repo, path, ref) {
  const encodedPath = path.replace(/^\/+/, "").split("/").map(encodeURIComponent).join("/");
  const url = new URL(`${apiUrl}/repos/${repo}/contents/${encodedPath}`);
  if (ref) url.searchParams.set("ref", ref);
  return url.toString();
}

export function nextLink(linkHeader) {
  const m = /<([^>]+)>;\s*rel="next"/.exec(linkHeader ?? "");
  return m ? m[1] : null;
}

// Hidden marker tying a triage issue in the permissions repo to the
// introduction issue it tracks.
export function triageMarker(repo, number) {
  return `<!-- approved-contributors-triage: ${repo}#${number} -->`;
}

export function parseTriageMarker(body) {
  const m = /<!-- approved-contributors-triage: ([\w.-]+\/[\w.-]+)#(\d+) -->/.exec(body ?? "");
  return m ? { repo: m[1], number: Number(m[2]) } : null;
}

// Quotes `text` as a markdown blockquote. Bare `#123` references are
// qualified with `repo`, so they don't resolve to the permissions repo.
export function quoteIntroduction(text, repo) {
  const qualified = (text ?? "").replace(/(^|[\s(])#(\d+)\b/g, `$1${repo}#$2`);
  return qualified
    .replace(/\r\n/g, "\n")
    .trim()
    .split("\n")
    .map((line) => (line ? `> ${line}` : ">"))
    .join("\n");
}
