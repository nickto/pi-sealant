/** What the user sees in Pi: the status line and notifications. */
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

type State = {
  // Undefined until the first smoke test or request finishes.
  health: "on" | "blocking" | undefined;
  // Kept apart from `health`, so that later requests don't hide a failed smoke test.
  smokeTest: "passed" | "missed" | "error" | undefined;
  // How many strings were redacted in the last request.
  redacted: number;
  scanning: boolean;
};

// Show "scanning…" only for slow scans, such as when resuming a session. A normal
// turn takes tens of ms, and showing it then would make the status flicker.
const SCANNING_DELAY_MS = 200;

function renderStatus({ health, smokeTest, redacted, scanning }: State): string | undefined {
  if (scanning) return "sealant: scanning…";
  if (!health) return undefined;
  if (health === "blocking") return "sealant: BLOCKING (betterleaks unavailable)";
  const status = redacted > 0 ? `sealant: redacted ${redacted} message part(s)` : "sealant: on";
  if (smokeTest === "missed") return `${status} (sample secret not redacted)`;
  if (smokeTest === "error") return `${status} (smoke test failed)`;
  return status;
}

export type Ui = ReturnType<typeof createUi>;

/** Holds the state of one extension instance. */
export function createUi() {
  const state: State = { health: undefined, smokeTest: undefined, redacted: 0, scanning: false };
  const warnedTypes = new Set<string>();

  const notify = (ctx: ExtensionContext, message: string, level: "warning" | "error") =>
    ctx.ui.notify(`sealant: ${message}`, level);

  const updateStatus = (ctx: ExtensionContext, patch: Partial<State>) => {
    Object.assign(state, patch);
    ctx.ui.setStatus("sealant", renderStatus(state));
  };

  /** Run `work`, showing "scanning…" if it takes a while. */
  const whileScanning = async <T>(ctx: ExtensionContext, work: () => Promise<T>): Promise<T> => {
    const timer = setTimeout(() => updateStatus(ctx, { scanning: true }), SCANNING_DELAY_MS);
    try {
      return await work();
    } finally {
      clearTimeout(timer);
      // Also after a failed or aborted scan, so "scanning…" never gets stuck.
      if (state.scanning) updateStatus(ctx, { scanning: false });
    }
  };

  /** Warns once per type, as the same history is scanned before every model call. */
  const warnUnrecognizedTypes = (ctx: ExtensionContext, slots: { unrecognizedType?: string }[]) => {
    for (const { unrecognizedType } of slots) {
      if (!unrecognizedType || warnedTypes.has(unrecognizedType)) continue;
      warnedTypes.add(unrecognizedType);
      notify(
        ctx,
        `unrecognized ${unrecognizedType}, probably from a newer Pi. All its text is scanned, ` +
          "but secrets could be missed or the request could break. Check for a pi-sealant update.",
        "warning",
      );
    }
  };

  return { notify, updateStatus, whileScanning, warnUnrecognizedTypes };
}
