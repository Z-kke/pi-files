import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type {
  ExtensionAPI,
  ExtensionCommandContext,
} from "@earendil-works/pi-coding-agent";
import { matchesKey } from "@earendil-works/pi-tui";
import {
  collect,
  coverage,
  plain,
  ReviewError,
} from "../src/review/snapshot.ts";
import { findings, instructions } from "../src/review/findings.ts";

const usage = "Usage: /review [staged] [--model provider/model-id]";
const inferenceMs = 180_000;
const contextReserve = 4096;
const providerFailure =
  "Provider error. Check access, limits and context size. No assessment.";

function outputAllowance(prompt: number) {
  if (prompt <= 6000) return 4096;
  if (prompt <= 18000) return 8192;
  if (prompt <= 32000) return 12288;
  return 16384;
}

export function reviewBudget(
  evidenceBytes: number,
  model: { contextWindow: number; maxTokens: number },
) {
  // Numbered JSON diffs measured about 3 bytes/token. Include the instructions
  // and leave at least Pi's fixed context margin for estimation and framing.
  const prompt = Math.ceil(
    (evidenceBytes + Buffer.byteLength(instructions)) / 3,
  );
  if (![model.contextWindow, model.maxTokens].every(Number.isSafeInteger))
    throw new ReviewError("Unknown model token limits. Nothing sent.");
  const maxTokens = Math.min(
    outputAllowance(prompt),
    model.maxTokens,
    model.contextWindow - prompt - contextReserve,
  );
  if (maxTokens < 4096)
    throw new ReviewError(
      `Need room for 4096 output tokens after ~${prompt} prompt tokens and ${contextReserve} reserve. Stage less or select a larger model. Nothing sent.`,
    );
  return { prompt, maxTokens };
}

function selectModel(ctx: ExtensionCommandContext, requested?: string) {
  const model = requested
    ? ctx.modelRegistry.find(
        requested.slice(0, requested.indexOf("/")),
        requested.slice(requested.indexOf("/") + 1),
      )
    : ctx.model;
  if (
    !model ||
    (requested && `${model.provider}/${model.id}` !== requested) ||
    model.api === "pi-virtual" ||
    (ctx.scopedModels.length &&
      !ctx.scopedModels.some(
        ({ model: m }) => m.provider === model.provider && m.id === model.id,
      ))
  )
    throw new ReviewError(
      "Select an available, in-scope, non-virtual provider/model.",
    );
  if (!ctx.modelRegistry.hasConfiguredAuth(model))
    throw new ReviewError("No configured access for this model.");
  if (
    model.compat &&
    "supportsMaxOutputTokens" in model.compat &&
    model.compat.supportsMaxOutputTokens === false
  )
    throw new ReviewError(
      "Model cannot request an output limit. Nothing sent.",
    );
  return model;
}

// Pi may override the base URL at request time. Do not resolve credentials
// during preview or display URL userinfo, paths, query strings or fragments.
function configuredOrigin(baseUrl: string) {
  const url = URL.parse(baseUrl);
  return url?.protocol === "https:" || url?.protocol === "http:"
    ? url.origin
    : "unavailable";
}

async function infer(
  ctx: ExtensionCommandContext,
  model: ReturnType<typeof selectModel>,
  content: string,
  maxTokens: number,
  cancel: AbortSignal,
) {
  const deadline = AbortSignal.timeout(inferenceMs);
  const signal = AbortSignal.any([cancel, deadline]);
  signal.throwIfAborted();
  try {
    const stream = ctx.modelRegistry.streamSimple(
      model,
      {
        systemPrompt: instructions,
        messages: [{ role: "user", content, timestamp: Date.now() }],
      },
      {
        signal,
        sessionId: randomUUID(),
        cacheRetention: "none",
        // Codex auto transport can retry WebSocket setup and fall back to SSE
        // independently of the HTTP retry limit.
        transport: "sse",
        maxRetries: 0,
        maxTokens,
        timeoutMs: inferenceMs,
      },
    );
    // SDK timeouts may only cover headers or idle time. Bound the whole call
    // even if the provider ignores cancellation.
    const response = await Promise.race([
      stream.result(),
      new Promise<never>((_, reject) => {
        signal.throwIfAborted();
        signal.addEventListener("abort", () => reject(signal.reason), {
          once: true,
        });
      }),
    ]);
    signal.throwIfAborted();
    return response;
  } catch (error) {
    if (
      deadline.aborted ||
      (error instanceof Error && error.name === "TimeoutError")
    )
      throw new ReviewError("Inference timed out. No assessment.");
    throw new ReviewError(providerFailure);
  }
}

type ReviewResponse = Awaited<ReturnType<typeof infer>>;

function describeUsage(u: ReviewResponse["usage"]) {
  if (!u) return "usage unavailable";
  const counts = [u.input, u.cacheRead, u.cacheWrite, u.output];
  if (
    counts.every((n) => Number.isSafeInteger(n) && n >= 0) &&
    counts.some((n) => n > 0)
  ) {
    const prompt = u.input + u.cacheRead + u.cacheWrite;
    const reasoning =
      u.reasoning !== undefined &&
      Number.isSafeInteger(u.reasoning) &&
      u.reasoning > 0 &&
      u.reasoning <= u.output
        ? ` (${u.reasoning} reasoning)`
        : "";
    return `Pi tokens: ${prompt} prompt (${u.input} input + ${u.cacheRead} cache read + ${u.cacheWrite} cache write), ${u.output} output${reasoning}`;
  }
  if (Number.isSafeInteger(u.totalTokens) && u.totalTokens > 0)
    return `Pi tokens: ${u.totalTokens} total (breakdown unavailable)`;
  return "usage unavailable";
}

function reviewText(
  response: ReviewResponse,
  model: ReturnType<typeof selectModel>,
  maxTokens: number,
) {
  // Pi resolves error events as messages too. Never infer truncation just
  // from a token count, or parse a partial result as a clean assessment.
  if (response.stopReason === "length")
    throw new ReviewError(
      `Output limit reached (${maxTokens} tokens requested). Stage a smaller change. No assessment.`,
    );
  if (response.rawStopReason?.startsWith("incomplete"))
    throw new ReviewError("Provider returned an incomplete assessment.");
  if (response.stopReason === "aborted")
    throw new ReviewError("Provider aborted the request. No assessment.");
  if (response.stopReason === "error" || response.errorMessage)
    throw new ReviewError(providerFailure);
  if (
    response.stopReason !== "stop" ||
    response.rawStopReason === "queued" ||
    response.rawStopReason === "in_progress" ||
    response.provider !== model.provider ||
    response.model !== model.id ||
    response.content.some((c) => c.type === "toolCall")
  )
    throw new ReviewError(
      "Incomplete assessment or unexpected model response.",
    );
  const text = response.content
    .filter((c) => c.type === "text")
    .map((c) => c.text)
    .join("");
  if (!text.trim())
    throw new ReviewError("Incomplete assessment: no review text.");
  return text;
}

async function run(
  args: string,
  ctx: ExtensionCommandContext,
  controller: AbortController,
) {
  const start = performance.now();
  const signal = AbortSignal.any([
    controller.signal,
    ...(ctx.signal ? [ctx.signal] : []),
  ]);
  let requestTime = "";
  let tokens = "usage unavailable";
  let scopeReport = "";
  let target = "";
  let failure =
    "Cannot read bounded Git changes. Check HEAD, repository and file sizes.";
  let result: string;
  let level: "info" | "warning" | "error" = "warning";
  const unsubscribe = ctx.ui.onTerminalInput((data) => {
    if (matchesKey(data, "escape")) {
      controller.abort();
      return { consume: true };
    }
    return undefined;
  });
  try {
    const match = /^(?:(staged)(?:\s+|$))?(?:--model\s+([^/\s]+\/\S+))?$/.exec(
      args.trim(),
    );
    if (!match) throw new ReviewError(usage);
    const scope = match[1] ? "staged" : "working";
    const snapshot = await collect(ctx.cwd, scope, signal);
    scopeReport = coverage(snapshot);
    if (!snapshot.files.length)
      throw new ReviewError("No eligible tracked text changes. Nothing sent.");
    failure = "Cannot resolve review model.";
    const model = selectModel(ctx, match[2]);
    target = plain(`${model.provider}/${model.id}`);
    const content = JSON.stringify(snapshot.files);
    const bytes = Buffer.byteLength(content);
    const { prompt, maxTokens } = reviewBudget(bytes, model);
    const confirmed = await ctx.ui.confirm(
      `Send ${bytes} evidence bytes to ${target}?`,
      [
        `Configured origin: ${configuredOrigin(model.baseUrl)} (runtime routing may differ).`,
        `~${prompt} prompt + ${maxTokens} requested output tokens (including any reasoning); ${contextReserve} reserve in ${model.contextWindow} context.`,
        `One request, no retries, ${inferenceMs / 1000}s inference limit, six findings max. Only proceed for approved source and provider.`,
        scopeReport,
      ].join("\n"),
      { signal },
    );
    if (!confirmed) controller.abort();
    signal.throwIfAborted();
    async function verifySnapshot() {
      failure = "Could not verify snapshot freshness. No assessment.";
      const current = await collect(ctx.cwd, snapshot.scope, signal);
      signal.throwIfAborted();
      if (!isDeepStrictEqual(snapshot, current))
        throw new ReviewError(
          "Stale snapshot. Changes detected; rerun review.",
        );
    }
    ctx.ui.setStatus("review", "Reviewing · Esc cancels");
    await verifySnapshot();
    failure = "Invalid provider response. No assessment.";
    const requestStart = performance.now();
    const response = await infer(
      ctx,
      model,
      content,
      maxTokens,
      signal,
    ).finally(() => {
      requestTime = `${((performance.now() - requestStart) / 1000).toFixed(1)}s inference`;
    });
    signal.throwIfAborted();
    tokens = describeUsage(response.usage);
    const report = findings(
      reviewText(response, model, maxTokens),
      snapshot.locations,
    );
    await verifySnapshot();
    result = `${snapshot.partial ? "Partial" : "Completed"} review\n${report}`;
    if (!snapshot.partial) level = "info";
  } catch (error) {
    if (signal.aborted) result = "Review cancelled. No assessment.";
    else {
      result = `Review not completed: ${error instanceof ReviewError ? error.message : failure}`;
      if (requestTime) level = "error";
    }
  } finally {
    unsubscribe();
    ctx.ui.setStatus("review", undefined);
  }
  ctx.ui.notify(
    [
      result,
      scopeReport,
      `${target} · ${requestTime ? `1 request · ${requestTime}` : "0 requests"} · ${tokens} · ${((performance.now() - start) / 1000).toFixed(1)}s elapsed`,
    ]
      .filter(Boolean)
      .join("\n\n"),
    level,
  );
}

export default function review(pi: ExtensionAPI) {
  let active: AbortController | undefined;
  pi.registerCommand("review", {
    description: `Independent read-only diff review. ${usage}`,
    handler: async (args, ctx) => {
      if (!ctx.hasUI || ctx.mode !== "tui")
        throw new Error(
          "Review requires interactive Pi terminal confirmation.",
        );
      if (active || !ctx.isIdle())
        return ctx.ui.notify(
          "Wait for the current operation to finish.",
          "warning",
        );
      active = new AbortController();
      try {
        await run(args, ctx, active);
      } finally {
        active = undefined;
      }
    },
  });
  pi.on("session_shutdown", () => active?.abort());
}
