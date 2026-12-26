/**
 * pi-sealant: a Pi extension that redacts secrets from the system prompt and
 * conversation before they are sent to the model. Each hook below converts what
 * Pi is about to send to strings, redacts them, and puts them back.
 *
 * It fails closed: if a scan fails, the run, compaction or branch summary is
 * cancelled and the original text is not sent.
 */
import type {
  ContextWithSystemEvent,
  ExtensionAPI,
  ExtensionContext,
  SessionBeforeTreeResult,
} from "@earendil-works/pi-coding-agent";
import { createRedactor } from "./redact.ts";
import { smokeTest } from "./smoke-test.ts";
import { putBack, slotInField, slotsInEntry, slotsInMessage, type TextSlot, textsOf } from "./text-slots.ts";
import { createUi } from "./ui.ts";

/** Redacts the slots in place. Returns how many were changed. */
type RedactSlots = (slots: TextSlot[]) => Promise<number>;

interface Hook<R> {
  /** Redacts the event's text and hands it to Pi. The event is blocked if this throws. */
  run(redact: RedactSlots): Promise<R | undefined>;
  /** Makes sure that nothing original is sent. */
  block(): R;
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
  const ui = createUi();

  /** Runs a hook, or blocks the event if that fails. `what` names the event to the user. */
  const guard = async <R>(
    what: string,
    event: { type: string; signal?: AbortSignal },
    ctx: ExtensionContext,
    { run, block }: Hook<R>,
  ): Promise<R | undefined> => {
    const signal = event.signal ?? ctx.signal;
    try {
      return await run(async (slots) => {
        const redacted = await ui.whileScanning(ctx, () => redactor.redactMany(textsOf(slots), signal));
        ui.warnUnrecognizedTypes(ctx, slots);
        return putBack(slots, redacted);
      });
    } catch (e) {
      // Before block(), which can abort the signal.
      if (!signal?.aborted) ui.notify(ctx, `${what} blocked: ${(e as Error).message}`, "error");
      return block();
    }
  };

  pi.on("session_start", (_event, ctx) => smokeTest(redactor, ui, ctx));

  // Fired before each model call with a deep copy of the system prompt and
  // messages, which can be modified before they are sent.
  pi.on("context_with_system", (event, ctx) =>
    guard("request", event, ctx, {
      async run(redact) {
        const { messages } = event;
        const changed = await redact(messages.flatMap(slotsInMessage));
        ui.updateStatus(ctx, { health: "on", redacted: changed });
        // Returning undefined leaves the context as it is.
        return changed > 0 ? { messages } : undefined;
      },
      block() {
        ctx.abort();
        // Just in case the abort doesn't work (it should), these are sent instead.
        return { messages: blockedRequestMessages() };
      },
    }),
  );

  // Compaction and branch summaries call the model without the event above, so
  // their input is redacted separately. Cancelling is the only way to fail closed:
  // Pi ignores errors thrown by handlers.

  pi.on("session_before_compact", (event, ctx) =>
    guard("compaction", event, ctx, {
      async run(redact) {
        const { preparation, customInstructions } = event;
        // Clone, as these are the stored session messages.
        const messagesToSummarize = structuredClone(preparation.messagesToSummarize);
        const turnPrefixMessages = structuredClone(preparation.turnPrefixMessages);
        const previous = { summary: preparation.previousSummary };
        const instructions = { text: customInstructions };
        await redact([
          ...[...messagesToSummarize, ...turnPrefixMessages].flatMap(slotsInMessage),
          ...slotInField(previous, "summary"),
          ...slotInField(instructions, "text"),
        ]);
        // Pi offers no way to replace these.
        if (instructions.text !== customInstructions) throw new Error("instructions contain a secret");
        Object.assign(preparation, { messagesToSummarize, turnPrefixMessages, previousSummary: previous.summary });
        return undefined;
      },
      block: () => ({ cancel: true }),
    }),
  );

  pi.on("session_before_tree", (event, ctx) =>
    guard<SessionBeforeTreeResult>("branch summary", event, ctx, {
      async run(redact) {
        const { preparation } = event;
        if (!preparation.userWantsSummary) return undefined;
        // Clone, as these are the stored session entries.
        const entries = structuredClone(preparation.entriesToSummarize);
        const instructions = { text: preparation.customInstructions };
        await redact([...entries.flatMap(slotsInEntry), ...slotInField(instructions, "text")]);
        // Pi keeps a reference to this array, so replace its contents, not the array.
        preparation.entriesToSummarize.splice(0, entries.length, ...entries);
        return { customInstructions: instructions.text };
      },
      block: () => ({ cancel: true }),
    }),
  );
}
