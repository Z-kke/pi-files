import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import type {
  ExtensionAPI,
  ExtensionCommandContext,
} from "@earendil-works/pi-coding-agent";
import review, { reviewBudget } from "../extensions/review.ts";
import { collect, maxBytes } from "../src/review/snapshot.ts";
import { findings, instructions } from "../src/review/findings.ts";

async function fixture(t: TestContext, initial = "old\n", attributes?: string) {
  const cwd = await mkdtemp(join(tmpdir(), "pi-review-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "core.hooksPath=/dev/null", ...args], {
      cwd,
      encoding: "utf8",
      env: {
        PATH: process.env.PATH,
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
      },
    });
  const write = (text: string, path = "lib.ts") =>
    writeFile(join(cwd, path), text);
  git("init", "--quiet");
  await write(initial);
  if (attributes) await write(attributes, ".gitattributes");
  git("add", ".");
  git(
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.invalid",
    "commit",
    "-qm",
    "fixture",
  );
  return { cwd, git, write };
}

const finding = {
  id: 2,
  severity: "major",
  title: "Regression",
  evidence: "trigger",
  impact: "lost update",
  action: "restore the guard",
};
const model = {
  provider: "mock",
  id: "test",
  api: "mock",
  baseUrl: "https://example.invalid/v1",
  contextWindow: 32000,
  maxTokens: 16384,
};
const response = {
  provider: "mock",
  model: "test",
  stopReason: "stop",
  content: [{ type: "text", text: JSON.stringify({ findings: [finding] }) }],
  usage: {
    input: 120,
    output: 40,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 160,
  },
};

function harness(cwd: string, result = async (): Promise<unknown> => response) {
  let run!: (args: string, ctx: ExtensionCommandContext) => Promise<void>;
  let shutdown!: () => void;
  let input: ((key: string) => unknown) | undefined;
  const calls: Parameters<
    ExtensionCommandContext["modelRegistry"]["streamSimple"]
  >[] = [];
  const messages: string[] = [];
  review({
    registerCommand(name: string, cmd: { handler: typeof run }) {
      assert.equal(name, "review");
      run = cmd.handler;
    },
    on(_name: string, handler: () => void) {
      shutdown = handler;
    },
  } as unknown as ExtensionAPI);
  const ctx = {
    cwd,
    mode: "tui",
    isIdle: () => true,
    hasUI: true,
    model,
    scopedModels: [] as { model: typeof model }[],
    modelRegistry: {
      find: (provider: string, id: string) => ({ ...model, provider, id }),
      hasConfiguredAuth: () => true,
      streamSimple(...args: (typeof calls)[number]) {
        calls.push(args);
        return { result };
      },
    },
    ui: {
      setStatus() {},
      onTerminalInput(fn: typeof input) {
        input = fn;
        return () => {
          input = undefined;
        };
      },
      confirm: async (title: string, message: string) => {
        messages.push(title, message);
        return true;
      },
      notify(text: string) {
        messages.push(text);
      },
    },
  };
  return {
    ctx,
    calls,
    messages,
    shutdown: () => shutdown(),
    escape: () => input?.("\x1b"),
    async invoke(args = "") {
      await run(args, ctx as unknown as ExtensionCommandContext);
      assert.equal(input, undefined);
      return messages.at(-1)!;
    },
  };
}

test("working and staged review send only the selected snapshot, with no history, tools or index writes", async (t) => {
  const { cwd, git, write } = await fixture(t);
  await write("staged-only\n");
  git("add", "lib.ts");
  await write("working-only\n");
  await write("never disclose", "private.ts");
  const index = await readFile(join(cwd, ".git/index"));
  const h = harness(cwd);
  const report = await h.invoke("staged --model mock/test");
  assert.match(report, /Partial review/);
  assert.match(report, /MAJOR · lib.ts:1/);
  assert.match(report, /120 prompt .*40 output/);
  assert.match(h.messages[1]!, /Untracked.*private.ts/);
  await h.invoke();
  assert.equal(h.calls.length, 2);
  for (const [i, [, context, options]] of h.calls.entries()) {
    assert.equal(context.messages.length, 1);
    assert.equal(context.tools, undefined);
    assert.match(JSON.stringify(context), i ? /working-only/ : /staged-only/);
    assert.doesNotMatch(
      JSON.stringify(context),
      i ? /staged-only/ : /working-only/,
    );
    assert.doesNotMatch(JSON.stringify(context), /private.ts|never disclose/);
    assert.equal(options?.maxTokens, 4096);
    assert.equal(options?.timeoutMs, 180_000);
    assert.equal(options?.transport, "sse");
    assert.equal(options?.maxRetries, 0);
  }
  assert.notEqual(h.calls[0]![2]?.sessionId, h.calls[1]![2]?.sessionId);
  assert.deepEqual(await readFile(join(cwd, ".git/index")), index);
});

test("preview shows only the configured HTTP origin, never URL secrets", async (t) => {
  const { cwd, write } = await fixture(t);
  await write("change");
  for (const [baseUrl, expected] of [
    [
      "https://private:private@custom.invalid:8443/private?q=private#private",
      "https://custom.invalid:8443",
    ],
    ["data:text/plain,private", "unavailable"],
    ["not a URL: private", "unavailable"],
  ] as const) {
    const h = harness(cwd);
    h.ctx.model = { ...model, baseUrl };
    await h.invoke();
    assert.ok(h.messages[1]?.includes(`Configured origin: ${expected}`));
    assert.doesNotMatch(h.messages.join("\n"), /private/);
    assert.doesNotMatch(
      JSON.stringify(h.calls[0]![1]),
      /custom\.invalid|private/,
    );
  }
});

test("output tiers include the instructions and fit the model and context", () => {
  const large = { ...model, contextWindow: 272000, maxTokens: 128000 };
  for (const [threshold, allowance] of [
    [6000, 4096],
    [18000, 8192],
    [32000, 12288],
  ] as const) {
    const bytes = 3 * threshold - Buffer.byteLength(instructions);
    assert.equal(reviewBudget(bytes, large).maxTokens, allowance);
    assert.equal(reviewBudget(bytes + 1, large).maxTokens, allowance + 4096);
  }
  assert.equal(reviewBudget(maxBytes, large).maxTokens, 16384);
  const observed = reviewBudget(46447, large);
  assert.equal(observed.maxTokens, 8192);
  const limited = { ...model, contextWindow: observed.prompt + 4096 + 5000 };
  assert.equal(reviewBudget(46447, limited).maxTokens, 5000);
  assert.equal(
    reviewBudget(46447, { ...limited, maxTokens: 4500 }).maxTokens,
    4500,
  );
  assert.throws(
    () => reviewBudget(46447, { ...model, maxTokens: NaN }),
    /Unknown/,
  );
});

test("preview and single request use the same capped allowance; insufficient room blocks both", async (t) => {
  const { cwd, write } = await fixture(t);
  await write("x".repeat(50000));
  const h = harness(cwd);
  h.ctx.model = { ...model, maxTokens: 7000 };
  const report = await h.invoke();
  assert.match(report, /1 request · .*s inference .*s elapsed/);
  const [, context, options] = h.calls[0]!;
  const bytes = Buffer.byteLength(String(context.messages[0]!.content));
  const { prompt } = reviewBudget(bytes, model);
  assert.match(h.messages[0]!, new RegExp(`${bytes} evidence bytes`));
  assert.match(
    h.messages[1]!,
    new RegExp(`~${prompt} prompt \\+ 7000 requested output`),
  );
  assert.match(h.messages[1]!, /no retries, 180s inference limit/);
  assert.equal(options?.maxTokens, 7000);
  h.ctx.model = { ...model, contextWindow: prompt + 8191 };
  assert.match(await h.invoke(), /Need room/);
  h.ctx.model = { ...model, maxTokens: 4095 };
  assert.match(await h.invoke(), /Need room/);
  Object.assign(h.ctx.model, { compat: { supportsMaxOutputTokens: false } });
  assert.match(await h.invoke(), /cannot request an output limit/);
  assert.equal(h.messages.length, 6);
  assert.equal(h.calls.length, 1);
});

test("64 paths fit; a 65th stops the whole review before confirmation", async (t) => {
  const { cwd, git, write } = await fixture(t);
  for (let i = 0; i < 64; i++) await write("new", `file${i}`);
  git("add", ".");
  const snapshot = await collect(cwd, "staged", new AbortController().signal);
  assert.equal(snapshot.files.length, 64);
  await write("changed");
  const h = harness(cwd);
  assert.match(await h.invoke(), /Over 64 changed paths/);
  assert.equal(h.messages.length, 1);
  assert.equal(h.calls.length, 0);
});

test("no transmission for untracked-only, restricted paths, secrets, symlinks or binary changes", async (t) => {
  const { cwd, write, git } = await fixture(t);
  const h = harness(cwd);
  await write("private", "new.ts");
  assert.match(await h.invoke(), /Untracked.*new.ts/);
  await write("private", ".env.local");
  await write(["token", '"sensitive_value"'].join(" = "), "data.txt");
  await write("x\0y", "binary");
  await symlink("new.ts", join(cwd, "link"));
  git("add", ".env.local", "data.txt", "binary", "link");
  assert.match(await h.invoke(), /Excluded \(4\)/);
  assert.equal(h.calls.length, 0);
});

test("camel-case credential assignments block transmission without blocking references", async (t) => {
  const { cwd, git, write } = await fixture(t);
  const value = "x".repeat(24);
  for (const key of [
    "accessToken",
    "clientSecret",
    "dbPassword",
    "serviceApiKey",
  ])
    await write(JSON.stringify({ [key]: value }), `${key}.json`);
  await write("const accessToken = getToken();\n");
  git("add", ".");
  const h = harness(cwd);
  assert.match(await h.invoke("staged"), /Excluded \(4\)/);
  const evidence = JSON.stringify(h.calls[0]![1]);
  assert.match(evidence, /getToken/);
  assert.ok(!evidence.includes(value));
});

test("a changed literal on the next line is screened against its unchanged key", async (t) => {
  const prefix = "const accessToken =\n  ";
  const { cwd, write } = await fixture(t, prefix + "null;\n");
  await write(prefix + JSON.stringify("x".repeat(24)) + ";\n");
  const h = harness(cwd);
  assert.match(await h.invoke(), /possible secret/);
  assert.equal(h.calls.length, 0);
});

test("authentication source and credential stores remain restricted", async (t) => {
  const { cwd, git, write } = await fixture(t);
  await mkdir(join(cwd, "auth"));
  for (const path of [
    "auth.ts",
    "auth/helper.ts",
    "auth.json",
    "credentials.js",
  ])
    await write("private", path);
  git("add", ".");
  const h = harness(cwd);
  assert.match(await h.invoke("staged"), /Excluded \(4\)/);
  assert.equal(h.calls.length, 0);
});

test("valid replacement characters round-trip in paths and text", async (t) => {
  const { cwd, git, write } = await fixture(t);
  await write("valid \ufffd\n");
  await write("more\n", "valid-\ufffd.ts");
  git("add", ".");
  const h = harness(cwd);
  assert.match(await h.invoke("staged"), /Completed review/);
  const evidence = JSON.stringify(h.calls[0]![1]);
  assert.match(evidence, /valid \ufffd/);
  assert.match(evidence, /valid-\ufffd.ts/);
});

test("invalid UTF-8 excludes just its patch but invalid path metadata stops review", async (t) => {
  const { cwd, git, write } = await fixture(t);
  await write("safe change\n");
  await writeFile(join(cwd, "legacy.txt"), Buffer.from([0x61, 0xff, 0x62]));
  git("add", ".");
  const h = harness(cwd);
  assert.match(await h.invoke("staged"), /legacy.txt .*UTF-8/);
  const evidence = JSON.stringify(h.calls[0]![1]);
  assert.match(evidence, /safe change/);
  assert.doesNotMatch(evidence, /legacy|\ufffd/);
  await writeFile(
    Buffer.concat([Buffer.from(`${cwd}/`), Buffer.from([0xff])]),
    "bad path",
  );
  git("add", ".");
  assert.match(await h.invoke("staged"), /Invalid UTF-8 in Git metadata/);
  assert.equal(h.calls.length, 1);
});

test("detector and test source are eligible, but credentials in either still exclude the file", async (t) => {
  const { cwd, git, write } = await fixture(t);
  const detector = await readFile(
    new URL("../src/review/snapshot.ts", import.meta.url),
    "utf8",
  );
  const tests = await readFile(import.meta.filename, "utf8");
  await write(detector);
  await write(tests, "lib.test.ts");
  git("add", ".");
  const h = harness(cwd);
  assert.match(await h.invoke("staged"), /Completed review/);
  assert.match(h.messages[1]!, /Selected \(2\)/);

  const value = "x".repeat(32);
  await write(detector + ["-----BEGIN", "RSA PRIVATE KEY-----"].join(" "));
  await write(tests + ["github_pat", value].join("_"), "lib.test.ts");
  await write(["API_TOKEN", JSON.stringify(value)].join(" =\n"), "config.ts");
  await write(JSON.stringify({ password: value }), "other.test.ts");
  git("add", ".");
  assert.match(await h.invoke("staged"), /Excluded \(4\)/);
  assert.equal(h.calls.length, 1);
});

test("local Git settings cannot expand the six lines of context", async (t) => {
  const middle = "a\n".repeat(6) + "outside preview\n" + "b\n".repeat(6);
  const { cwd, git, write } = await fixture(t, `old\n${middle}old\n`);
  git("config", "diff.interHunkContext", "10");
  await write(`new\n${middle}new\n`);
  const h = harness(cwd);
  await h.invoke();
  assert.doesNotMatch(JSON.stringify(h.calls[0]![1]), /outside preview/);
});

test("credentials in context and deleted lines still block submission", async (t) => {
  const key = ["sk", "x".repeat(24)].join("-");
  const { cwd, write } = await fixture(t, `${key}\nold\n`);
  const h = harness(cwd);
  for (const text of [`${key}\nnew\n`, "new\n"]) {
    await write(text);
    assert.match(await h.invoke(), /possible secret/);
  }
  assert.equal(h.calls.length, 0);
});

test("Pi prompt usage includes both cache buckets without relying on totalTokens", async (t) => {
  const { cwd, write } = await fixture(t);
  await write("change");
  for (const [usage, expected] of [
    [
      {
        input: 3,
        cacheRead: 0,
        cacheWrite: 5106,
        output: 1869,
        totalTokens: 6978,
      },
      /5109 prompt \(3 input \+ 0 cache read \+ 5106 cache write\), 1869 output/,
    ],
    [
      { input: 2, cacheRead: 21, cacheWrite: 5, output: 7, totalTokens: 0 },
      /28 prompt .*7 output/,
    ],
    [{ totalTokens: 40 }, /40 total \(breakdown unavailable\)/],
    [
      { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, totalTokens: 0 },
      /usage unavailable/,
    ],
    [undefined, /usage unavailable/],
  ] as const) {
    const h = harness(cwd, async () => ({ ...response, usage }));
    assert.match(await h.invoke(), expected);
  }
});

test("a directory replacement cannot pull restricted descendants into the parent patch", async (t) => {
  const { cwd, write, git } = await fixture(t);
  git("rm", "lib.ts");
  await mkdir(join(cwd, "lib.ts"));
  await write("private", "lib.ts/.env");
  await write("private", "source.lfs");
  await write("*.lfs filter=lfs\n", ".gitattributes");
  git("add", ".");
  const h = harness(cwd);
  await h.invoke("staged");
  assert.equal(h.calls.length, 1);
  assert.doesNotMatch(JSON.stringify(h.calls[0]![1]), /private|source.lfs/);
});

test("a staged deletion includes only base lines when the working copy is untracked", async (t) => {
  const { cwd, git, write } = await fixture(t, "original\nsecond\n");
  git("rm", "--cached", "lib.ts");
  await write("private replacement\n");
  const h = harness(cwd);
  const report = await h.invoke("staged");
  assert.match(report, /lib.ts:2 \(base\)/);
  assert.match(report, /Untracked.*lib.ts/);
  const evidence = JSON.stringify(h.calls[0]![1]);
  assert.match(evidence, /-original/);
  assert.doesNotMatch(evidence, /private replacement/);
  await h.invoke();
  for (const [, context] of h.calls)
    assert.doesNotMatch(JSON.stringify(context), /private replacement/);
});

for (const [flag, tag] of [
  ["assume-unchanged", "h"],
  ["skip-worktree", "S"],
] as const)
  test(`${flag} working edits are disclosed locally, not inspected or sent`, async (t) => {
    const { cwd, git, write } = await fixture(t);
    git("update-index", `--${flag}`, "lib.ts");
    await write("private working change");
    const h = harness(cwd);
    const hiddenOnly = await h.invoke();
    assert.equal(h.calls.length, 0);
    await write("one\ntwo\n", "visible.ts");
    git("add", "visible.ts");
    assert.match(await h.invoke(), /Partial review/);
    assert.match(hiddenOnly, new RegExp(flag));
    assert.match(h.messages.at(-2)!, new RegExp(flag));
    assert.match(await h.invoke("staged"), /Completed review/);
    for (const [, context] of h.calls)
      assert.doesNotMatch(
        JSON.stringify(context),
        /lib\.ts|private working change/,
      );
    assert.equal(git("ls-files", "-v", "lib.ts"), `${tag} lib.ts\n`);
  });

test("intent-to-add does not authorize file content", async (t) => {
  const { cwd, write, git } = await fixture(t);
  await write("not staged", "new.ts");
  git("add", "-N", "new.ts");
  const h = harness(cwd);
  for (const args of ["", "staged"])
    assert.match(await h.invoke(args), /new.ts/);
  assert.equal(h.calls.length, 0);
});

test("intent-to-add replacement is omitted from working evidence; staged review keeps only the base deletion", async (t) => {
  const { cwd, write, git } = await fixture(t, "original\nsecond\n");
  git("rm", "--cached", "lib.ts");
  await write("private replacement\n");
  git("add", "-N", "lib.ts");
  await write("one\ntwo\n", "visible.ts");
  git("add", "visible.ts");
  const h = harness(cwd);
  const working = await h.invoke();
  assert.doesNotMatch(
    JSON.stringify(h.calls[0]![1]),
    /private replacement|lib\.ts/,
  );
  assert.match(working, /Untracked.*lib\.ts/);
  const staged = await h.invoke("staged");
  assert.match(staged, /Untracked.*lib\.ts/);
  const evidence = JSON.stringify(h.calls[1]![1]);
  assert.match(evidence, /-original/);
  assert.doesNotMatch(evidence, /private replacement/);
  for (const [, context] of h.calls)
    assert.match(JSON.stringify(context), /visible\.ts/);
});

test("removing a filter cannot expose base content in modified or deleted files", async (t) => {
  const { cwd, git, write } = await fixture(
    t,
    "protected base\n",
    "lib.ts filter=custom\n",
  );
  await write("*.md text\n", ".gitattributes");
  await write("replacement\n");
  const h = harness(cwd);
  const working = await h.invoke();
  git("add", ".");
  const staged = await h.invoke("staged");
  await rm(join(cwd, "lib.ts"));
  git("add", "-u");
  const deleted = await h.invoke("staged");
  assert.equal(h.calls.length, 3);
  for (const [, context] of h.calls)
    assert.doesNotMatch(JSON.stringify(context), /protected base|replacement/);
  for (const report of [working, staged, deleted])
    assert.match(report, /Excluded .*lib\.ts/);
});

test("new staged file, deleted base lines and explicit alternate model", async (t) => {
  const { cwd, write, git } = await fixture(t);
  git("rm", "lib.ts");
  await write("--- content\n+++ content\n", "new file.ts");
  git("add", "new file.ts");
  const snapshot = await collect(cwd, "staged", new AbortController().signal);
  assert.deepEqual(snapshot.locations, [
    "lib.ts:1 (base)",
    "new file.ts:1",
    "new file.ts:2",
  ]);
  const h = harness(cwd, async () => ({
    ...response,
    provider: "approved",
    model: "group/name",
    content: [{ type: "text", text: '{"findings":[]}' }],
  }));
  assert.match(
    await h.invoke("--model approved/group/name"),
    /Completed review/,
  );
  assert.equal(h.calls[0]![0].id, "group/name");
  assert.equal(h.ctx.model, model);
});

test("no calls on oversized changes, Git filters, declined preview, invalid options or model restrictions", async (t) => {
  const { cwd, write, git } = await fixture(t);
  const h = harness(cwd);
  await write("a".repeat(maxBytes));
  assert.match(await h.invoke(), /exceeds/);
  await write("change");
  h.ctx.ui.confirm = async () => false;
  assert.match(await h.invoke(), /cancelled/);
  assert.match(await h.invoke("branch"), /Usage/);
  h.ctx.scopedModels = [{ model }];
  assert.match(await h.invoke("--model other/test"), /in-scope/);
  git("config", "filter.custom.clean", "false");
  assert.match(await h.invoke(), /filters/);
  assert.equal(h.calls.length, 0);
});

test("an error alongside empty findings is not a completed review", async (t) => {
  const { cwd, write } = await fixture(t);
  await write("change");
  const h = harness(cwd, async () => ({
    ...response,
    content: [
      {
        type: "text",
        text: '{"findings":[],"error":"Unable to assess this change"}',
      },
    ],
  }));
  const report = await h.invoke();
  assert.match(report, /Invalid review output/);
  assert.doesNotMatch(report, /No substantiated findings|Completed review/);
  assert.throws(() =>
    findings(JSON.stringify({ findings: [{ ...finding, error: true }] }), [
      "a:1",
      "a:2",
    ]),
  );
});

test("confirmation cannot send stale evidence or its unapproved replacement", async (t) => {
  const { cwd, write } = await fixture(t);
  await write("preview");
  const h = harness(cwd);
  h.ctx.ui.confirm = async () => {
    await write("replacement");
    return true;
  };
  assert.match(await h.invoke(), /Stale snapshot/);
  assert.equal(h.calls.length, 0);
});

test("staged review refuses conflicting diff attributes in either direction", async (t) => {
  const { cwd, git, write } = await fixture(t);
  await write("staged change");
  git("add", "lib.ts");
  const h = harness(cwd);
  await write("*.ts -diff\n", ".gitattributes");
  assert.match(await h.invoke("staged"), /diff attributes/);
  git("add", ".gitattributes");
  await write("*.ts diff\n", ".gitattributes");
  assert.match(await h.invoke("staged"), /diff attributes/);
  assert.equal(h.calls.length, 0);
  await write("*.ts -diff\n*.md diff\n", ".gitattributes");
  const snapshot = await collect(cwd, "staged", new AbortController().signal);
  assert.deepEqual(
    snapshot.files.map((f) => f.path),
    [".gitattributes"],
  );
  assert.match(snapshot.excluded.join(), /lib.ts/);
});

test("stale evidence and invalid model responses cannot become clean reviews", async (t) => {
  const { cwd, write } = await fixture(t);
  await write("change");
  const stale = harness(cwd, async () => {
    await write("changed again");
    return response;
  });
  assert.match(await stale.invoke(), /Stale/);
  for (const [failure, expected] of [
    [
      { stopReason: "length", rawStopReason: "incomplete.max_output_tokens" },
      /Output limit reached/,
    ],
    [
      {
        stopReason: "error",
        rawStopReason: "incomplete.content_filter",
        errorMessage: "private",
      },
      /incomplete assessment/,
    ],
    [{ stopReason: "error", errorMessage: "private" }, /Provider error/],
    [{ errorMessage: "private" }, /Provider error/],
    [{ stopReason: "deferred" }, /Incomplete assessment/],
    [{ stopReason: "aborted", errorMessage: "private" }, /Provider aborted/],
    [{ rawStopReason: "in_progress" }, /Incomplete assessment/],
    [{ rawStopReason: "queued" }, /Incomplete assessment/],
    [{ provider: "different" }, /unexpected model/],
    [{ content: [{ type: "toolCall" }] }, /Incomplete assessment/],
    [{ content: [{ type: "thinking" }] }, /no review text/],
    [{ content: [{ type: "text", text: "bad" }] }, /Invalid review output/],
  ] as const) {
    const h = harness(cwd, async () => ({ ...response, ...failure }));
    const report = await h.invoke();
    assert.match(report, expected);
    assert.doesNotMatch(report, /private|Completed review|Regression/);
    assert.equal(h.calls.length, 1);
  }
  const h = harness(cwd, async () => {
    throw new Error("private provider error");
  });
  const report = await h.invoke();
  assert.match(report, /Provider error/);
  assert.doesNotMatch(report, /private provider error/);
});

test("stop reason, not output count, decides exhaustion even with parseable JSON", async (t) => {
  const { cwd, write } = await fixture(t);
  await write("change");
  for (const stopReason of ["length", "stop"]) {
    const h = harness(cwd, async () => ({
      ...response,
      stopReason,
      usage: {
        ...response.usage,
        output: 4096,
        reasoning: 3000,
        totalTokens: 4216,
      },
      content: [{ type: "text", text: '{"findings":[]}' }],
    }));
    const report = await h.invoke();
    assert.match(report, /4096 output \(3000 reasoning\)/);
    if (stopReason === "length") {
      assert.match(report, /Output limit reached/);
      assert.doesNotMatch(report, /No substantiated findings/);
    } else assert.match(report, /Completed review/);
    assert.equal(h.calls.length, 1);
  }
});

test("inference deadline starts after confirmation and stops a hung provider without retry", async (t) => {
  const { cwd, write } = await fixture(t);
  await write("change");
  const deadline = new AbortController();
  const timer = t.mock.method(AbortSignal, "timeout", () => deadline.signal);
  const h = harness(
    cwd,
    () => new Promise(() => queueMicrotask(() => deadline.abort())),
  );
  let timersAtConfirmation = -1;
  h.ctx.ui.confirm = async () => {
    timersAtConfirmation = timer.mock.callCount();
    return true;
  };
  assert.match(await h.invoke(), /Inference timed out/);
  assert.equal(timersAtConfirmation, 0);
  assert.equal(timer.mock.calls[0]!.arguments[0], 180_000);
  assert.equal(h.calls.length, 1);
  assert.equal(h.calls[0]![2]?.signal?.aborted, true);
});

for (const cancel of ["escape", "shutdown"] as const)
  test(`${cancel} stops even a non-cooperative provider`, async (t) => {
    const { cwd, write } = await fixture(t);
    await write("change");
    const h = harness(
      cwd,
      () => new Promise(() => queueMicrotask(() => h[cancel]())),
    );
    assert.match(await h.invoke(), /cancelled/);
    assert.equal(h.calls[0]![2]?.signal?.aborted, true);
  });

test("review instructions and parser agree on text limits", () => {
  assert.match(instructions, /800 UTF-16/);
  assert.match(instructions, /32000 UTF-16/);
  const parse = (size: number) =>
    findings(
      JSON.stringify({ findings: [{ ...finding, action: "x".repeat(size) }] }),
      ["a:1", "a:2"],
    );
  assert.doesNotThrow(() => parse(800));
  assert.throws(() => parse(801));
  const full = '{"findings":[]}'.padEnd(32000);
  assert.doesNotThrow(() => findings(full, []));
  assert.throws(() => findings(full + " ", []));
});

test("findings require a concrete citation, remove terminal controls and collapse identical reports", () => {
  const parse = (items: unknown[]) =>
    findings(JSON.stringify({ findings: items }), ["a:1 (base)", "a:1"]);
  assert.match(parse([]), /not approval/);
  assert.throws(() => parse(Array(7).fill(finding)));
  assert.throws(() => parse([{ ...finding, id: 3 }]));
  assert.throws(() => parse([{ ...finding, action: "" }]));
  assert.doesNotMatch(parse([{ ...finding, title: "\x1b[2J" }]), /\x1b/);
  assert.equal(parse([finding, finding]), parse([finding]));
});
