/**
 * pi-sealant: a pi extension that redacts secrets from the system prompt and
 * conversation before they are sent to the model. Scanning is done by
 * betterleaks (see ./redact.ts).
 *
 * It fails closed: if a scan fails, the run, compaction or branch summary is
 * cancelled and the original text is not sent.
 */
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { redactBranchSummary, redactCompaction, redactMessages } from "./conversation.ts";
import { createRedactor } from "./redact.ts";
import { detectsTestToken } from "./self-test.ts";
import { createStatus, type Status } from "./status.ts";

// Show "scanning…" only for slow scans, such as when resuming a session. A normal
// turn takes tens of ms, and showing it then would make the status flicker.
const SCANNING_DELAY_MS = 200;

/** Run `work`, showing "scanning…" if it takes a while. */
async function whileScanning<T>(status: Status, ctx: ExtensionContext, work: () => Promise<T>): Promise<T> {
  const timer = setTimeout(() => status.update(ctx, { scanning: true }), SCANNING_DELAY_MS);
  try {
    return await work();
  } finally {
    clearTimeout(timer);
    // Also after a failed or aborted scan, so "scanning…" never gets stuck.
    if (status.scanning) status.update(ctx, { scanning: false });
  }
}

/**
 * Extension entry point: creates the redactor and registers the event handlers.
 */
export default function (pi: ExtensionAPI) {
  const redactor = createRedactor();
  const status = createStatus();

  pi.on("session_start", async (_event, ctx) => {
    try {
      const detected = await detectsTestToken(redactor);
      // Only warn, as a narrow config can be deliberate.
      if (!detected) {
        ctx.ui.notify(
          "sealant: betterleaks did not detect a test GitHub token, so secrets may reach the model. " +
            "If BETTERLEAKS_CONFIG is meant to add to the default rules, set `useDefault = true` under `[extend]`.",
          "warning",
        );
      }
      status.update(ctx, { health: "on", selfTest: detected ? "passed" : "missed", redacted: 0 });
    } catch (e) {
      status.update(ctx, { health: "blocking", selfTest: "error", redacted: 0 });
      ctx.ui.notify(`sealant: ${(e as Error).message}. All requests will be blocked.`, "error");
    }
  });

  // "context_with_system" is fired before each model call with a deep copy of the
  // system prompt and messages, which can be modified before they are sent.
  pi.on("context_with_system", async (event, ctx) => {
    try {
      const changed = await whileScanning(status, ctx, () => redactMessages(redactor, event.messages, ctx.signal));
      status.update(ctx, { health: "on", redacted: changed });

      // Returning undefined leaves the context as it is.
      return changed > 0 ? { messages: event.messages } : undefined;
    } catch (e) {
      // Fail closed: stop the run and make sure nothing original can be sent.
      // No error if the user cancelled.
      if (!ctx.signal?.aborted) ctx.ui.notify(`sealant: request blocked: ${(e as Error).message}`, "error");
      ctx.abort();

      // Just in case the abort doesn't work (it should), these are sent instead
      // of the original messages. Pi expects a system message first.
      const timestamp = Date.now();
      return {
        messages: [
          { role: "system", content: "", timestamp },
          { role: "user", content: "[sealant: request blocked because secret scanning failed]", timestamp },
        ],
      };
    }
  });

  // Compaction and branch summaries call the model without the hook above, so
  // their input is redacted here. Cancelling is the only way to fail closed: pi
  // ignores errors thrown by handlers.
  pi.on("session_before_compact", async (event, ctx) => {
    try {
      const { preparation, customInstructions, signal } = event;
      const redacted = await whileScanning(status, ctx, () =>
        redactCompaction(redactor, preparation, customInstructions, signal),
      );
      Object.assign(preparation, redacted);
    } catch (e) {
      // No error if the user cancelled.
      if (!event.signal?.aborted) ctx.ui.notify(`sealant: compaction blocked: ${(e as Error).message}`, "error");
      return { cancel: true };
    }
  });

  pi.on("session_before_tree", async (event, ctx) => {
    const prep = event.preparation;
    if (!prep.userWantsSummary) return;
    try {
      const { entries, customInstructions } = await whileScanning(status, ctx, () =>
        redactBranchSummary(redactor, prep, event.signal),
      );
      // Pi keeps a reference to this array, so replace its contents, not the array.
      prep.entriesToSummarize.splice(0, entries.length, ...entries);
      return { customInstructions };
    } catch (e) {
      // No error if the user cancelled.
      if (!event.signal?.aborted) ctx.ui.notify(`sealant: branch summary blocked: ${(e as Error).message}`, "error");
      return { cancel: true };
    }
  });
}
