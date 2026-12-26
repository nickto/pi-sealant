/** Redacts each kind of conversation data that Pi is about to send to a model. */
import type { SessionBeforeCompactEvent, SessionBeforeTreeEvent } from "@earendil-works/pi-coding-agent";
import { REPLACEMENT } from "./betterleaks.ts";
import type { Redactor } from "./redact.ts";
import { type Message, slotInField, slotsInEntry, slotsInMessage, type TextSlot } from "./text-slots.ts";

/**
 * Write the redacted strings back. Returns how many were changed, and which
 * unrecognized roles and types were among those scanned.
 */
async function redactSlots(redactor: Redactor, slots: TextSlot[], signal?: AbortSignal) {
  // Blank values are not scanned: a prefix alone holds nothing to redact.
  const inputs = slots.map(({ text, prefix }) => (text.trim() ? prefix + text : ""));
  const outputs = await redactor.redactMany(inputs, signal);

  let changed = 0;
  slots.forEach(({ text, prefix, set }, i) => {
    if (!text.trim()) return;
    // If the prefix was altered, we cannot tell which part is the value, so
    // drop all of it rather than corrupt it or let the original through.
    const redacted = outputs[i].startsWith(prefix) ? outputs[i].slice(prefix.length) : REPLACEMENT;
    if (redacted === text) return;
    set(redacted);
    changed++;
  });
  const unrecognizedTypes = [...new Set(slots.flatMap((slot) => slot.unrecognizedType ?? []))];
  return { changed, unrecognizedTypes };
}

/** Redacts the messages in place. */
export function redactMessages(redactor: Redactor, messages: Message[], signal?: AbortSignal) {
  return redactSlots(redactor, messages.flatMap(slotsInMessage), signal);
}

/**
 * Returns redacted copies of the compaction input. Throws if the custom
 * instructions contain a secret, as they cannot be replaced.
 */
export async function redactCompaction(
  redactor: Redactor,
  preparation: SessionBeforeCompactEvent["preparation"],
  customInstructions: string | undefined,
  signal?: AbortSignal,
) {
  // Clone, as these are the stored session messages.
  const messagesToSummarize = structuredClone(preparation.messagesToSummarize);
  const turnPrefixMessages = structuredClone(preparation.turnPrefixMessages);
  const previous = { summary: preparation.previousSummary };
  const instructions = { summary: customInstructions };

  const slots = [
    ...[...messagesToSummarize, ...turnPrefixMessages].flatMap(slotsInMessage),
    ...slotInField(previous, "summary"),
    ...slotInField(instructions, "summary"),
  ];
  const { unrecognizedTypes } = await redactSlots(redactor, slots, signal);
  if (instructions.summary !== customInstructions) throw new Error("instructions contain a secret");

  const redacted = { messagesToSummarize, turnPrefixMessages, previousSummary: previous.summary };
  return { redacted, unrecognizedTypes };
}

/** Returns redacted copies of the branch summary input. */
export async function redactBranchSummary(
  redactor: Redactor,
  preparation: SessionBeforeTreeEvent["preparation"],
  signal?: AbortSignal,
) {
  const entries = structuredClone(preparation.entriesToSummarize);
  const instructions = { summary: preparation.customInstructions };
  const slots = [...entries.flatMap(slotsInEntry), ...slotInField(instructions, "summary")];
  const { unrecognizedTypes } = await redactSlots(redactor, slots, signal);
  return { entries, customInstructions: instructions.summary, unrecognizedTypes };
}
