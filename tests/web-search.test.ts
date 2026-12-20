import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runSearch } from "../extensions/lib/web-search.ts";
import { getKagiApiKey } from "../extensions/web-search.ts";

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

test("uses the Pi Kagi credential before other search backends", async () => {
  let requestedUrl = "";
  let authorization = "";
  let body: any;
  globalThis.fetch = async (input, init) => {
    requestedUrl = String(input);
    authorization = new Headers(init?.headers).get("authorization") ?? "";
    body = JSON.parse(String(init?.body));
    return new Response(
      JSON.stringify({
        data: {
          search: [
            {
              title: "Kagi result",
              url: "https://example.com",
              snippet: "From Kagi",
              time: "2026-12-20T00:00:00Z",
            },
          ],
          related_search: [{ title: "Related search" }],
        },
      }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  };

  const outcome = await runSearch({
    query: "Pi documentation",
    kagiApiKey: "kagi-from-pi-auth",
    env: { EXA_API_KEY: "exa-key", KAGI_API_KEY: "kagi-from-env" },
    signal: AbortSignal.timeout(1000),
  });

  assert.equal(outcome.backend, "kagi");
  assert.equal(outcome.resultCount, 1);
  assert.match(outcome.text, /Kagi result/);
  assert.match(outcome.text, /Published: 2026-12-20T00:00:00Z/);
  assert.doesNotMatch(outcome.text, /Related search/);
  assert.equal(requestedUrl, "https://kagi.com/api/v1/search");
  assert.equal(authorization, "Bearer kagi-from-pi-auth");
  assert.equal(body.query, "Pi documentation");
});

test("uses KAGI_API_KEY without a Pi credential", async () => {
  let authorization = "";
  globalThis.fetch = async (_input, init) => {
    authorization = new Headers(init?.headers).get("authorization") ?? "";
    return new Response(JSON.stringify({ data: { search: [] } }), {
      status: 200,
    });
  };

  const outcome = await runSearch({
    query: "Pi documentation",
    env: { KAGI_API_KEY: "kagi-from-env" },
    signal: AbortSignal.timeout(1000),
  });

  assert.equal(outcome.backend, "kagi");
  assert.equal(authorization, "Bearer kagi-from-env");
});

test("reads only an API key from the Kagi entry in Pi auth.json", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-web-search-test-"));
  const authPath = join(dir, "auth.json");
  await writeFile(
    authPath,
    JSON.stringify({ kagi: { type: "api_key", key: "kagi-from-pi-auth" } }),
    { mode: 0o600 },
  );
  assert.equal(getKagiApiKey(authPath), "kagi-from-pi-auth");

  await writeFile(
    authPath,
    JSON.stringify({ kagi: { type: "oauth", access: "not-an-api-key" } }),
  );
  assert.equal(getKagiApiKey(authPath), undefined);
  assert.equal(getKagiApiKey(join(dir, "missing.json")), undefined);
});

test("redacts a Pi Kagi credential from API errors", async () => {
  globalThis.fetch = async () =>
    new Response("invalid key kagi-from-pi-auth", { status: 401 });

  await assert.rejects(
    runSearch({
      query: "Pi documentation",
      kagiApiKey: "kagi-from-pi-auth",
      env: {},
      signal: AbortSignal.timeout(1000),
    }),
    (error: Error) => {
      assert.doesNotMatch(error.message, /kagi-from-pi-auth/);
      assert.match(error.message, /\[REDACTED\]/);
      return true;
    },
  );
});
