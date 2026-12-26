/** Redacts the text slots found in a conversation. */
import { REPLACEMENT } from "./betterleaks.ts";
import type { Redactor } from "./redact.ts";
import type { TextSlot } from "./text-slots.ts";

/**
 * Redacts the slots in place. Returns how many were changed, and which
 * unrecognized roles and types were among those scanned.
 */
export async function redactSlots(redactor: Redactor, slots: TextSlot[], signal?: AbortSignal) {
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
