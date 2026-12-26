/** The status line: what is known so far, and the text shown for it. */
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

type State = {
  // Undefined until the first self-test or request finishes.
  health: "on" | "blocking" | undefined;
  // Kept apart from `health`, so that later requests don't hide a failed self-test.
  selfTest: "passed" | "missed" | "error" | undefined;
  // How many strings were redacted in the last request.
  redacted: number;
  scanning: boolean;
};

function renderStatus({ health, selfTest, redacted, scanning }: State): string | undefined {
  if (scanning) return "sealant: scanning…";
  if (!health) return undefined;
  if (health === "blocking") return "sealant: BLOCKING (betterleaks unavailable)";
  const status = redacted > 0 ? `sealant: redacted ${redacted} message part(s)` : "sealant: on";
  if (selfTest === "missed") return `${status} (test secret not detected)`;
  if (selfTest === "error") return `${status} (self-test failed)`;
  return status;
}

export type Status = ReturnType<typeof createStatus>;

/** Holds the state of one extension instance. Change it only through update(). */
export function createStatus() {
  const state: State = { health: undefined, selfTest: undefined, redacted: 0, scanning: false };
  return {
    update(ctx: ExtensionContext, patch: Partial<State>) {
      Object.assign(state, patch);
      ctx.ui.setStatus("sealant", renderStatus(state));
    },
    get scanning() {
      return state.scanning;
    },
  };
}
