/**
 * pi-sealant: a Pi extension that redacts secrets from the system prompt and
 * conversation before they are sent to the model. This module registers the hooks,
 * ./sealant.ts handles every event the same way, and ./events.ts has what differs
 * between events.
 * Scanning is done by betterleaks (see ./betterleaks.ts).
 *
 * It fails closed: if a scan fails, the run, compaction or branch summary is
 * cancelled and the original text is not sent.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { branchSummary, compaction, modelRequest } from "./events.ts";
import { createSealant } from "./sealant.ts";

export default function (pi: ExtensionAPI) {
  const { smokeTest, guard } = createSealant();

  pi.on("session_start", (_event, ctx) => smokeTest(ctx));
  pi.on("context_with_system", guard(modelRequest));
  pi.on("session_before_compact", guard(compaction));
  pi.on("session_before_tree", guard(branchSummary));
}
