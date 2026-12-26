/** Checks that a sample secret is redacted from a message, as in a real request. */
import { REPLACEMENT } from "./betterleaks.ts";
import { redactSlots } from "./conversation.ts";
import type { Redactor } from "./redact.ts";
import { slotsInMessage } from "./text-slots.ts";

// A dummy GitHub token, split so secret scanners don't flag it.
const SAMPLE_TOKEN = "ghp_" + "aB3dE5fG7hJ9kL1mN3pQ5rS7tU9vW1xY3zA5";

/**
 * True if the token was replaced with the placeholder. False if betterleaks runs
 * but does not redact it: with some configs it has none of the default rules.
 * Rejects if betterleaks fails.
 */
export async function redactsSampleToken(redactor: Redactor): Promise<boolean> {
  const message = { role: "user" as const, content: `sealant smoke test ${SAMPLE_TOKEN}`, timestamp: Date.now() };
  await redactSlots(redactor, slotsInMessage(message));
  return message.content === `sealant smoke test ${REPLACEMENT}`;
}
