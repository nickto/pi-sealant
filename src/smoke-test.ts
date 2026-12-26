/** Checks at startup that a sample secret is redacted from a message, as in a real request. */
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { type Redactor, REPLACEMENT } from "./redact.ts";
import { putBack, slotsInMessage, textsOf } from "./text-slots.ts";
import type { Ui } from "./ui.ts";

// A dummy GitHub token, split so secret scanners don't flag it.
const SAMPLE_TOKEN = "ghp_" + "aB3dE5fG7hJ9kL1mN3pQ5rS7tU9vW1xY3zA5";

const SAMPLE_TOKEN_MISSED =
  "betterleaks did not redact a sample GitHub token, so secrets may reach the model. " +
  "If BETTERLEAKS_CONFIG is meant to add to the default rules, set `useDefault = true` under `[extend]`.";

export async function smokeTest(redactor: Redactor, ui: Ui, ctx: ExtensionContext) {
  const message = { role: "user" as const, content: `sealant smoke test ${SAMPLE_TOKEN}`, timestamp: Date.now() };
  try {
    const slots = slotsInMessage(message);
    putBack(slots, await redactor.redactMany(textsOf(slots)));
    // With some configs, betterleaks runs but has none of the default rules. Only
    // warn, as a narrow config can be deliberate.
    const passed = message.content === `sealant smoke test ${REPLACEMENT}`;
    if (!passed) ui.notify(ctx, SAMPLE_TOKEN_MISSED, "warning");
    ui.updateStatus(ctx, { health: "on", smokeTest: passed ? "passed" : "missed", redacted: 0 });
  } catch (e) {
    ui.updateStatus(ctx, { health: "blocking", smokeTest: "error", redacted: 0 });
    ui.notify(ctx, `${(e as Error).message}. All requests will be blocked.`, "error");
  }
}
