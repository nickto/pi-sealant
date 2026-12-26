/**
 * pi-sealant: a pi extension that redacts secrets from the system prompt and
 * conversation before they are sent to the model. Scanning is done by
 * betterleaks (see ./redact.ts).
 *
 * It fails closed: if a scan fails, the run, compaction or branch summary is
 * cancelled and the original text is not sent.
 */
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { REPLACEMENT } from "./betterleaks.ts";
import { createRedactor, type Redactor } from "./redact.ts";
import { createStatus, type Status } from "./status.ts";
import { slotInField, slotsInEntry, slotsInMessage, type TextSlot } from "./text-slots.ts";

// A dummy GitHub token for the self-test, split so secret scanners don't flag it.
const TEST_TOKEN = "ghp_" + "aB3dE5fG7hJ9kL1mN3pQ5rS7tU9vW1xY3zA5";

// Show "scanning…" only for slow scans, such as when resuming a session. A normal
// turn takes tens of ms, and showing it then would make the status flicker.
const SCANNING_DELAY_MS = 200;

/** Redact the strings in place. Returns how many were changed. */
async function redactAll(
  redactor: Redactor,
  status: Status,
  ctx: ExtensionContext,
  tasks: TextSlot[],
  signal?: AbortSignal,
): Promise<number> {
  const timer = setTimeout(() => status.update(ctx, { scanning: true }), SCANNING_DELAY_MS);
  let results: string[];
  try {
    // Blank values are not scanned: a prefix alone holds nothing to redact.
    const inputs = tasks.map((t) => (t.text.trim() ? t.prefix + t.text : ""));
    results = (await redactor.redactMany(inputs, signal)).map((res, i) => {
      const { text, prefix } = tasks[i];
      if (!text.trim()) return text;
      // If the prefix was altered, we cannot tell which part is the value, so
      // drop all of it rather than corrupt it or let the original through.
      return res.startsWith(prefix) ? res.slice(prefix.length) : REPLACEMENT;
    });
  } finally {
    clearTimeout(timer);
    // Also after a failed or aborted scan, so "scanning…" never gets stuck.
    if (status.scanning) status.update(ctx, { scanning: false });
  }

  let changed = 0;
  tasks.forEach((t, i) => {
    if (results[i] !== t.text) {
      t.set(results[i]);
      changed++;
    }
  });
  return changed;
}

/**
 * Extension entry point: creates the redactor and registers the event handlers.
 */
export default function (pi: ExtensionAPI) {
  const redactor = createRedactor();
  const status = createStatus();

  // Check that betterleaks is available and detects a dummy token: with some
  // configs it runs fine but has none of the default rules.
  pi.on("session_start", async (_event, ctx) => {
    try {
      const res = await redactor.redact(`sealant self-test ${TEST_TOKEN}`);
      // Only warn, as a narrow config can be deliberate.
      const missed = res.includes(TEST_TOKEN);
      if (missed) {
        ctx.ui.notify(
          "sealant: betterleaks did not detect a test GitHub token, so secrets may reach the model. " +
            "If BETTERLEAKS_CONFIG is meant to add to the default rules, set `useDefault = true` under `[extend]`.",
          "warning",
        );
      }
      status.update(ctx, { health: "on", selfTest: missed ? "missed" : "passed", redacted: 0 });
    } catch (e) {
      status.update(ctx, { health: "blocking", selfTest: "error", redacted: 0 });
      ctx.ui.notify(`sealant: ${(e as Error).message}. All requests will be blocked.`, "error");
    }
  });

  // "context_with_system" is fired before each model call with a deep copy of the
  // system prompt and messages, which can be modified before they are sent.
  pi.on("context_with_system", async (event, ctx) => {
    try {
      const changed = await redactAll(redactor, status, ctx, event.messages.flatMap(slotsInMessage), ctx.signal);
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
      const prep = event.preparation;
      // Clone, as these are the stored session messages.
      prep.messagesToSummarize = structuredClone(prep.messagesToSummarize);
      prep.turnPrefixMessages = structuredClone(prep.turnPrefixMessages);
      const previous = { summary: prep.previousSummary };
      const instructions = { summary: event.customInstructions };
      await redactAll(
        redactor,
        status,
        ctx,
        [
          ...[...prep.messagesToSummarize, ...prep.turnPrefixMessages].flatMap(slotsInMessage),
          ...slotInField(previous, "summary"),
          ...slotInField(instructions, "summary"),
        ],
        event.signal,
      );
      // The /compact instructions cannot be replaced.
      if (instructions.summary !== event.customInstructions) throw new Error("instructions contain a secret");
      prep.previousSummary = previous.summary;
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
      const entries = structuredClone(prep.entriesToSummarize);
      const instructions = { summary: prep.customInstructions };
      const slots = [...entries.flatMap(slotsInEntry), ...slotInField(instructions, "summary")];
      await redactAll(redactor, status, ctx, slots, event.signal);
      // Pi keeps a reference to this array, so replace its contents, not the array.
      prep.entriesToSummarize.splice(0, entries.length, ...entries);
      return { customInstructions: instructions.summary };
    } catch (e) {
      // No error if the user cancelled.
      if (!event.signal?.aborted) ctx.ui.notify(`sealant: branch summary blocked: ${(e as Error).message}`, "error");
      return { cancel: true };
    }
  });
}
