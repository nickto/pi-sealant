import { test } from "node:test";
import assert from "node:assert/strict";
import { runBetterleaks, REPLACEMENT } from "../src/betterleaks.ts";

// A fake GitHub token, split so that secret scanners don't flag this file.
const TOKEN = "ghp_" + "aB3dE5fG7hJ9kL1mN3pQ5rS7tU9vW1xY3zA5";

test("redacts a secret and keeps the text around it", () => {
  assert.equal(runBetterleaks(`before ${TOKEN} after`), `before ${REPLACEMENT} after`);
});

test("leaves text without secrets unchanged", () => {
  const text = "first line\n  second line\n";
  assert.equal(runBetterleaks(text), text);
});

test("redacts every secret in a multiline text", () => {
  assert.equal(
    runBetterleaks(`A=${TOKEN}\nB=2\nC=${TOKEN}\n`),
    `A=${REPLACEMENT}\nB=2\nC=${REPLACEMENT}\n`,
  );
});
