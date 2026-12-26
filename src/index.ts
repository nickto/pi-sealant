/**
 * pi-sealant: a Pi extension that redacts secrets from the system prompt and
 * conversation before they are sent to the model. This module is the only one
 * that interacts with Pi. Scanning is done by betterleaks (see ./betterleaks.ts).
 *
 * It fails closed: if a scan fails, the run, compaction or branch summary is
 * cancelled and the original text is not sent.
 */
import type { ContextWithSystemEvent, ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { redactBranchSummary, redactCompaction, redactMessages } from "./conversation.ts";
import { createRedactor } from "./redact.ts";
import { redactsSampleToken } from "./smoke-test.ts";
import { createStatus } from "./status.ts";

const SAMPLE_TOKEN_MISSED =
  "sealant: betterleaks did not redact a sample GitHub token, so secrets may reach the model. " +
  "If BETTERLEAKS_CONFIG is meant to add to the default rules, set `useDefault = true` under `[extend]`.";

const unrecognizedWarning = (unrecognizedType: string) =>
  `sealant: unrecognized ${unrecognizedType}, probably from a newer Pi. All its text is scanned, ` +
  "but secrets could be missed or the request could break. Check for a pi-sealant update.";

const statusLine = (ctx: ExtensionContext) => (text: string | undefined) => ctx.ui.setStatus("sealant", text);

function notifyUnlessCancelled(ctx: ExtensionContext, signal: AbortSignal | undefined, what: string, error: unknown) {
  if (!signal?.aborted) ctx.ui.notify(`sealant: ${what} blocked: ${(error as Error).message}`, "error");
}

/** Stand-ins for the original messages. Pi expects a system message first. */
function blockedRequestMessages(): ContextWithSystemEvent["messages"] {
  const timestamp = Date.now();
  return [
    { role: "system", content: "", timestamp },
    { role: "user", content: "[sealant: request blocked because secret scanning failed]", timestamp },
  ];
}

export default function (pi: ExtensionAPI) {
  const redactor = createRedactor();
  const status = createStatus();
  const warnedTypes = new Set<string>();

  // Once each, as the same history is scanned before every model call.
  const warnUnrecognizedTypes = (ctx: ExtensionContext, unrecognizedTypes: string[]) => {
    for (const unrecognizedType of unrecognizedTypes) {
      if (warnedTypes.has(unrecognizedType)) continue;
      warnedTypes.add(unrecognizedType);
      ctx.ui.notify(unrecognizedWarning(unrecognizedType), "warning");
    }
  };

  pi.on("session_start", async (_event, ctx) => {
    const show = statusLine(ctx);
    try {
      const redacted = await redactsSampleToken(redactor);
      // Only warn, as a narrow config can be deliberate.
      if (!redacted) ctx.ui.notify(SAMPLE_TOKEN_MISSED, "warning");
      status.update(show, { health: "on", smokeTest: redacted ? "passed" : "missed", redacted: 0 });
    } catch (e) {
      status.update(show, { health: "blocking", smokeTest: "error", redacted: 0 });
      ctx.ui.notify(`sealant: ${(e as Error).message}. All requests will be blocked.`, "error");
    }
  });

  // "context_with_system" is fired before each model call with a deep copy of the
  // system prompt and messages, which can be modified before they are sent.
  pi.on("context_with_system", async ({ messages }, ctx) => {
    const show = statusLine(ctx);
    try {
      const { changed, unrecognizedTypes } = await status.whileScanning(show, () =>
        redactMessages(redactor, messages, ctx.signal),
      );
      warnUnrecognizedTypes(ctx, unrecognizedTypes);
      status.update(show, { health: "on", redacted: changed });

      // Returning undefined leaves the context as it is.
      return changed > 0 ? { messages } : undefined;
    } catch (e) {
      // Fail closed: stop the run and make sure nothing original can be sent.
      notifyUnlessCancelled(ctx, ctx.signal, "request", e); // Before abort(), which aborts the signal.
      ctx.abort();
      // Just in case the abort doesn't work (it should), these are sent instead.
      return { messages: blockedRequestMessages() };
    }
  });

  // Compaction and branch summaries call the model without the hook above, so
  // their input is redacted here. Cancelling is the only way to fail closed: Pi
  // ignores errors thrown by handlers.
  pi.on("session_before_compact", async ({ preparation, customInstructions, signal }, ctx) => {
    try {
      const { redacted, unrecognizedTypes } = await status.whileScanning(statusLine(ctx), () =>
        redactCompaction(redactor, preparation, customInstructions, signal),
      );
      warnUnrecognizedTypes(ctx, unrecognizedTypes);
      Object.assign(preparation, redacted);
    } catch (e) {
      notifyUnlessCancelled(ctx, signal, "compaction", e);
      return { cancel: true };
    }
  });

  pi.on("session_before_tree", async ({ preparation, signal }, ctx) => {
    if (!preparation.userWantsSummary) return;
    try {
      const { entries, customInstructions, unrecognizedTypes } = await status.whileScanning(statusLine(ctx), () =>
        redactBranchSummary(redactor, preparation, signal),
      );
      warnUnrecognizedTypes(ctx, unrecognizedTypes);
      // Pi keeps a reference to this array, so replace its contents, not the array.
      preparation.entriesToSummarize.splice(0, entries.length, ...entries);
      return { customInstructions };
    } catch (e) {
      notifyUnlessCancelled(ctx, signal, "branch summary", e);
      return { cancel: true };
    }
  });
}
