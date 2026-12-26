/**
 * Converts each Pi event that leads to a model call to redactable text slots, and
 * the redacted text back to what Pi expects. What happens in between is the same
 * for all of them (see ./sealant.ts).
 */
import type {
  ContextEventResult,
  ContextWithSystemEvent,
  ExtensionContext,
  SessionBeforeCompactEvent,
  SessionBeforeCompactResult,
  SessionBeforeTreeEvent,
  SessionBeforeTreeResult,
} from "@earendil-works/pi-coding-agent";
import { slotInField, slotsInEntry, slotsInMessage, type TextSlot } from "./text-slots.ts";

export interface EventAdapter<E, R> {
  /** What is blocked if the scan fails, as shown to the user. */
  what: string;
  /** Whether the status line shows the outcome of this event. */
  updatesStatus: boolean;
  /** Finds the text to redact. Returns undefined if none of it is sent to a model. */
  prepare(event: E): PreparedEvent<R> | undefined;
  /** Makes sure that nothing original is sent. */
  block(ctx: ExtensionContext): R;
}

interface PreparedEvent<R> {
  /** Slots in copies of the text, unless Pi already passed a copy. */
  slots: TextSlot[];
  /** Hands the redacted text to Pi, once the slots are redacted. Throws if that is not possible. */
  apply(changed: number): R | undefined;
}

/** Stand-ins for the original messages. Pi expects a system message first. */
function blockedRequestMessages(): ContextWithSystemEvent["messages"] {
  const timestamp = Date.now();
  return [
    { role: "system", content: "", timestamp },
    { role: "user", content: "[sealant: request blocked because secret scanning failed]", timestamp },
  ];
}

/**
 * Fired before each model call with a deep copy of the system prompt and
 * messages, which can be modified before they are sent.
 */
export const modelRequest: EventAdapter<ContextWithSystemEvent, ContextEventResult> = {
  what: "request",
  updatesStatus: true,
  prepare: ({ messages }) => ({
    slots: messages.flatMap(slotsInMessage),
    // Returning undefined leaves the context as it is.
    apply: (changed) => (changed > 0 ? { messages } : undefined),
  }),
  block(ctx) {
    ctx.abort();
    // Just in case the abort doesn't work (it should), these are sent instead.
    return { messages: blockedRequestMessages() };
  },
};

// Compaction and branch summaries call the model without the event above, so
// their input is redacted separately. Cancelling is the only way to fail closed:
// Pi ignores errors thrown by handlers.

export const compaction: EventAdapter<SessionBeforeCompactEvent, SessionBeforeCompactResult> = {
  what: "compaction",
  updatesStatus: false,
  prepare({ preparation, customInstructions }) {
    // Clone, as these are the stored session messages.
    const messagesToSummarize = structuredClone(preparation.messagesToSummarize);
    const turnPrefixMessages = structuredClone(preparation.turnPrefixMessages);
    const previous = { summary: preparation.previousSummary };
    const instructions = { text: customInstructions };
    return {
      slots: [
        ...[...messagesToSummarize, ...turnPrefixMessages].flatMap(slotsInMessage),
        ...slotInField(previous, "summary"),
        ...slotInField(instructions, "text"),
      ],
      apply() {
        // Pi offers no way to replace these.
        if (instructions.text !== customInstructions) throw new Error("instructions contain a secret");
        Object.assign(preparation, { messagesToSummarize, turnPrefixMessages, previousSummary: previous.summary });
        return undefined;
      },
    };
  },
  block: () => ({ cancel: true }),
};

export const branchSummary: EventAdapter<SessionBeforeTreeEvent, SessionBeforeTreeResult> = {
  what: "branch summary",
  updatesStatus: false,
  prepare({ preparation }) {
    if (!preparation.userWantsSummary) return undefined;
    // Clone, as these are the stored session entries.
    const entries = structuredClone(preparation.entriesToSummarize);
    const instructions = { text: preparation.customInstructions };
    return {
      slots: [...entries.flatMap(slotsInEntry), ...slotInField(instructions, "text")],
      apply() {
        // Pi keeps a reference to this array, so replace its contents, not the array.
        preparation.entriesToSummarize.splice(0, entries.length, ...entries);
        return { customInstructions: instructions.text };
      },
    };
  },
  block: () => ({ cancel: true }),
};
