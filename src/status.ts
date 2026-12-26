/** The status line: what is known so far, and the text shown for it. */

type State = {
  // Undefined until the first smoke test or request finishes.
  health: "on" | "blocking" | undefined;
  // Kept apart from `health`, so that later requests don't hide a failed smoke test.
  smokeTest: "passed" | "missed" | "error" | undefined;
  // How many strings were redacted in the last request.
  redacted: number;
  scanning: boolean;
};

/** Displays the status line, or clears it if there is no text. */
type Show = (text: string | undefined) => void;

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

/** Holds the state of one extension instance. */
export function createStatus() {
  const state: State = { health: undefined, smokeTest: undefined, redacted: 0, scanning: false };

  const update = (show: Show, patch: Partial<State>) => {
    Object.assign(state, patch);
    show(renderStatus(state));
  };

  /** Run `work`, showing "scanning…" if it takes a while. */
  const whileScanning = async <T>(show: Show, work: () => Promise<T>): Promise<T> => {
    const timer = setTimeout(() => update(show, { scanning: true }), SCANNING_DELAY_MS);
    try {
      return await work();
    } finally {
      clearTimeout(timer);
      // Also after a failed or aborted scan, so "scanning…" never gets stuck.
      if (state.scanning) update(show, { scanning: false });
    }
  };

  return { update, whileScanning };
}
