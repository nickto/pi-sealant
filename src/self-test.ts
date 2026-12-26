/** Checks that betterleaks works and has rules that detect a common secret. */
import type { Redactor } from "./redact.ts";

// A dummy GitHub token, split so secret scanners don't flag it.
const TEST_TOKEN = "ghp_" + "aB3dE5fG7hJ9kL1mN3pQ5rS7tU9vW1xY3zA5";

/**
 * False if betterleaks runs but misses the token: with some configs it has none
 * of the default rules. Rejects if betterleaks fails.
 */
export async function detectsTestToken(redactor: Redactor): Promise<boolean> {
  const res = await redactor.redact(`sealant self-test ${TEST_TOKEN}`);
  return !res.includes(TEST_TOKEN);
}
