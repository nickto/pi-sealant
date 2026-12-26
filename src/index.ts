/**
 * pi-sealant: a Pi extension that redacts secrets from the system prompt and
 * conversation before they are sent to the model. This module registers the hooks
 * and handles every event the same way. What differs between events is in ./events.ts.
 * Scanning is done by betterleaks (see ./betterleaks.ts).
 *
 * It fails closed: if a scan fails, the run, compaction or branch summary is
 * cancelled and the original text is not sent.
 */
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { redactSlots } from "./conversation.ts";
import { branchSummary, compaction, type EventAdapter, modelRequest } from "./events.ts";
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

export default function (pi: ExtensionAPI) {
  const { smokeTest, guard } = createSealant();

  pi.on("session_start", (_event, ctx) => smokeTest(ctx));
  pi.on("context_with_system", guard(modelRequest));
  pi.on("session_before_compact", guard(compaction));
  pi.on("session_before_tree", guard(branchSummary));
}

/** Holds the state shared by the hooks of one extension instance. */
function createSealant() {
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

  const smokeTest = async (ctx: ExtensionContext) => {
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
  };

  /** A hook that redacts the event's text, or blocks the event if that fails. */
  const guard =
    <E extends { type: string; signal?: AbortSignal }, R>(adapter: EventAdapter<E, R>) =>
    async (event: E, ctx: ExtensionContext): Promise<R | undefined> => {
      const show = statusLine(ctx);
      const signal = event.signal ?? ctx.signal;
      try {
        const prepared = adapter.prepare(event);
        if (!prepared) return undefined;
        const { changed, unrecognizedTypes } = await status.whileScanning(show, () =>
          redactSlots(redactor, prepared.slots, signal),
        );
        const result = prepared.apply(changed);
        warnUnrecognizedTypes(ctx, unrecognizedTypes);
        if (adapter.updatesStatus) status.update(show, { health: "on", redacted: changed });
        return result;
      } catch (e) {
        // Before block(), which can abort the signal.
        if (!signal?.aborted) {
          ctx.ui.notify(`sealant: ${adapter.what} blocked: ${(e as Error).message}`, "error");
        }
        return adapter.block(ctx);
      }
    };

  return { smokeTest, guard };
}
