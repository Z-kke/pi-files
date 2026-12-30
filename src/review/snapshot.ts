import { isUtf8 } from "node:buffer";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const exec = promisify(execFile);
export type Scope = "working" | "staged";
export const maxBytes = 128 * 1024;
const maxFiles = 64;

export class ReviewError extends Error {}

export function plain(text: string): string {
  return text.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, "?");
}

// Keep Git's repository discovery, but not ambient helper commands, credentials,
// alternate indexes, optional index writes, or network access for missing blobs.
async function gitBytes(cwd: string, signal: AbortSignal, ...args: string[]) {
  signal.throwIfAborted();
  const { stdout } = await exec(
    "git",
    [
      "--no-optional-locks",
      "--literal-pathspecs",
      "-c",
      "core.fsmonitor=false",
      "-c",
      "core.hooksPath=/dev/null",
      "-c",
      "diff.suppressBlankEmpty=false",
      ...args,
    ],
    {
      cwd,
      signal,
      encoding: "buffer",
      timeout: 5000,
      maxBuffer: 512_000,
      env: {
        PATH: process.env.PATH,
        LC_ALL: "C",
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_ALLOW_PROTOCOL: "",
        GIT_TERMINAL_PROMPT: "0",
      },
    },
  );
  return stdout;
}

async function git(cwd: string, signal: AbortSignal, ...args: string[]) {
  const bytes = await gitBytes(cwd, signal, ...args);
  if (!isUtf8(bytes)) throw new ReviewError("Invalid UTF-8 in Git metadata.");
  return bytes.toString();
}

// ls-files -v uses lowercase for assume-unchanged and S for skip-worktree
// (s for both). Count paths once without opening hidden working copies.
async function countHidden(cwd: string, signal: AbortSignal) {
  try {
    const tags = await git(
      cwd,
      signal,
      "-c",
      "core.quotePath=true",
      "ls-files",
      "-v",
    );
    return tags.match(/^[a-zS] /gm)?.length ?? 0;
  } catch (error) {
    // A large index can exceed the Git output bound even for a tiny review.
    if (
      (error as NodeJS.ErrnoException).code ===
      "ERR_CHILD_PROCESS_STDIO_MAXBUFFER"
    )
      return null;
    throw error;
  }
}

const sensitivePath =
  /(?:^|\/)(?:\.env(?:\..*)?|\.npmrc|\.netrc|\.pypirc|\.ssh|\.aws|id_(?:rsa|ed25519|ecdsa).*|(?:auth|credentials?|secrets?)(?:\..*)?|[^/]+\.(?:pem|key|p12|pfx|jks))(?:\/|$)/i;
// Keep literal credential markers out of the patterns' own source.
const credential =
  /-{5}BEGIN [^\n]*PRIVATE KEY-{5}|\b(?:(?:gh[pousr]|github_pat)_|sk-[A-Za-z0-9_-]{16}|AKIA[A-Z0-9]{16})/i;
// Match key suffixes, including camelCase and environment variable names.
const assignment =
  /(?:password|api[_-]?key|token|secret)["']?\s*[:=]\s*(?:["'][^"'\n]{8,}|`[^`\n]{8,})/i;

function hasCredentialAssignment(lines: string[]) {
  // Check each side separately. An intervening deletion can otherwise hide
  // the link between an unchanged key and a new value on the next line.
  const before = [],
    after = [];
  for (const line of lines) {
    const text = line.slice(1);
    if (line[0] !== "+") before.push(text);
    if (line[0] !== "-") after.push(text);
  }
  return (
    assignment.test(before.join("\n")) || assignment.test(after.join("\n"))
  );
}

// Only real additions and deletions get citable IDs. Never interpret source
// lines as file headers, even if a line starts with +++ or ---.
function annotate(patch: string[], path: string, locations: string[]) {
  const lines: string[] = [];
  let before = 0,
    after = 0;
  for (const line of patch) {
    const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
    if (hunk) {
      before = Number(hunk[1]);
      after = Number(hunk[2]);
      lines.push(hunk[0]);
    } else if (lines.length && line) {
      const op = line[0];
      if (op === "+" || op === "-") {
        const location =
          op === "+" ? `${path}:${after}` : `${path}:${before} (base)`;
        lines.push(`[${locations.push(location)}] ${line}`);
      } else lines.push(line);
      if (op === " " || op === "+") after++;
      if (op === " " || op === "-") before++;
    }
  }
  return lines.join("\n");
}

export type Snapshot = Awaited<ReturnType<typeof collect>>;

export async function collect(cwd: string, scope: Scope, signal: AbortSignal) {
  const root = (await git(cwd, signal, "rev-parse", "--show-toplevel")).replace(
    /\n$/,
    "",
  );
  const run = (...args: string[]) => git(root, signal, ...args);
  const keys = await run("config", "--name-only", "--list", "--includes");
  if (/^filter\..*\.(clean|process)$/im.test(keys))
    throw new ReviewError("Repository Git filters are not supported.");
  const base = (await run("rev-parse", "--verify", "HEAD^{commit}")).trim();
  if (await run("ls-files", "--unmerged", "-z"))
    throw new ReviewError("Resolve index conflicts first.");
  const hidden = scope === "working" ? await countHidden(root, signal) : 0;
  const untracked = (
    await run("ls-files", "--others", "--exclude-standard", "-z")
  )
    .split("\0")
    .filter(Boolean);
  const diff = [
    "diff",
    "--no-color",
    "--no-ext-diff",
    "--no-textconv",
    "--no-renames",
    "--no-relative",
    "--ignore-submodules=none",
  ];
  // git add -N is absent from ls-files --others. A new path appears as A
  // only with intent entries visible. A replacement appears as D only with
  // them hidden. Compare both cached views without reading working copies.
  const addsAndDeletes = async (visibility: string) => {
    const names = await run(
      ...diff,
      "--cached",
      visibility,
      "--diff-filter=AD",
      "--name-only",
      "-z",
      base,
      "--",
    );
    return new Set(names.split("\0").filter(Boolean));
  };
  const staged = await addsAndDeletes("--ita-invisible-in-index");
  const visible = await addsAndDeletes("--ita-visible-in-index");
  for (const path of visible) if (!staged.has(path)) untracked.push(path);
  for (const path of staged) if (!visible.has(path)) untracked.push(path);
  diff.push("--ita-invisible-in-index");
  if (scope === "staged") diff.push("--cached");
  const fields = (await run(...diff, "--raw", "-z", base, "--")).split("\0");
  if (fields.length > 2 * maxFiles + 1)
    throw new ReviewError(
      `Over ${maxFiles} changed paths. Stage a smaller change.`,
    );
  const paths = fields.filter((_, i) => i % 2 === 1);
  const filtered = new Set<string>();
  if (paths.length) {
    // Even `diff --cached` uses working-tree diff attributes. A mismatch can
    // both hide staged text and expose content the index marks as binary.
    if (scope === "staged") {
      const args = ["-z", "diff", "--", ...paths];
      const indexed = await run("check-attr", "--cached", ...args);
      if (indexed !== (await run("check-attr", ...args)))
        throw new ReviewError(
          "Staged and working-tree diff attributes differ. Reconcile .gitattributes before reviewing the index.",
        );
    }
    // A patch includes deleted and context lines from the base, even if the
    // change removes the filter or its .gitattributes file.
    const target = scope === "staged" ? ["--cached"] : [];
    for (const source of [[`--source=${base}`], target]) {
      const attributes = (
        await run("check-attr", ...source, "-z", "filter", "--", ...paths)
      ).split("\0");
      for (let i = 0; i + 2 < attributes.length; i += 3) {
        if (!["unspecified", "unset"].includes(attributes[i + 2]!))
          filtered.add(attributes[i]!);
      }
    }
  }
  const files: { path: string; patch: string }[] = [];
  const excluded: string[] = [];
  const locations: string[] = [];
  const omitted = new Set(untracked);
  for (let i = 0; i < fields.length - 1; i += 2) {
    const entry = fields[i]!;
    const path = fields[i + 1]!;
    // A retained working copy can share a name with an index deletion.
    // Only the cached deletion is authorized, not the untracked replacement.
    if (omitted.has(path) && !(scope === "staged" && entry.endsWith(" D")))
      continue;
    if (entry.endsWith(" A") && !staged.has(path))
      throw new ReviewError(
        "Unconfirmed index addition. Check Git status and retry.",
      );
    if (
      !/^:(?:100644|100755|000000) (?:100644|100755|000000) [0-9a-f]+ [0-9a-f]+ [AMD]$/.test(
        entry,
      ) ||
      filtered.has(path) ||
      sensitivePath.test(path) ||
      credential.test(path) ||
      plain(path) !== path
    ) {
      excluded.push(`${plain(path)} (restricted or unsupported path)`);
      continue;
    }
    const bytes = await gitBytes(
      root,
      signal,
      ...diff,
      "--unified=6",
      "--inter-hunk-context=0",
      base,
      "--",
      path,
    );
    if (!isUtf8(bytes)) {
      excluded.push(`${path} (invalid UTF-8 patch)`);
      continue;
    }
    const patch = bytes.toString();
    const lines = patch.split("\n");
    // A literal pathspec can still match descendants after file -> directory
    // changes. Never send another path's hunks under this path's identity.
    if (
      patch.match(/^diff --git /gm)?.length !== 1 ||
      patch.includes("\0") ||
      !/^@@ /m.test(patch) ||
      credential.test(patch) ||
      hasCredentialAssignment(lines)
    ) {
      excluded.push(`${path} (possible secret or unsupported diff)`);
      continue;
    }
    files.push({ path, patch: annotate(lines, path, locations) });
    if (Buffer.byteLength(JSON.stringify(files)) > maxBytes)
      throw new ReviewError(
        `Diff exceeds ${maxBytes} evidence bytes. Stage a smaller change.`,
      );
  }
  const partial = excluded.length > 0 || untracked.length > 0 || hidden !== 0;
  return {
    scope,
    base,
    files,
    locations,
    excluded,
    untracked,
    hidden,
    partial,
  };
}

export function coverage(s: Snapshot) {
  const list = (paths: string[]) =>
    paths
      .slice(0, 12)
      .map((p) => plain(p).slice(0, 160))
      .join(", ") + (paths.length > 12 ? ` … +${paths.length - 12}` : "");
  return [
    `${s.scope === "staged" ? "Index only (unstaged edits excluded)" : "Tracked working tree"} vs ${s.base.slice(0, 12)} · text hunks only; no tests run`,
    `Selected (${s.files.length}): ${s.files.map((f) => JSON.stringify(f.path)).join(", ") || "none"}`,
    s.excluded.length && `Excluded (${s.excluded.length}): ${list(s.excluded)}`,
    s.hidden !== 0 &&
      `Git may omit working edits to assume-unchanged or skip-worktree paths (${s.hidden ?? "count unknown: index listing too large"}). Staged versions may still appear.`,
    s.untracked.length &&
      `Untracked working copies, not sent (${s.untracked.length}): ${list(s.untracked)}. Stage intended files to include them.`,
  ]
    .filter(Boolean)
    .join("\n");
}
