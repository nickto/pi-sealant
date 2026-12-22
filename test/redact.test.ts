import { test } from "node:test";
import assert from "node:assert/strict";
import { createRedactor } from "../redact.ts";

const TOKEN = "ghp_" + "aB3dE5fG7hJ9kL1mN3pQ5rS7tU9vW1xY3zA5";

test("redacts a GitHub token", async () => {
  const r = createRedactor();
  const out = await r.redact(`my token is ${TOKEN} ok`);
  assert.equal(out, "my token is [REDACTED] ok");
});

test("leaves clean text unchanged", async () => {
  const r = createRedactor();
  const text = "hello world\nno secrets here\n";
  assert.equal(await r.redact(text), text);
});

test("redacts more texts than the concurrency limit", async () => {
  const r = createRedactor({ concurrency: 2 });
  const out = await Promise.all([1, 2, 3, 4, 5].map((i) => r.redact(`${i} ${TOKEN}`)));
  assert.deepEqual(out, [1, 2, 3, 4, 5].map((i) => `${i} [REDACTED]`));
});

test("fails with a clear message when betterleaks is not on PATH", async () => {
  const path = process.env.PATH;
  process.env.PATH = "/nonexistent";
  try {
    await assert.rejects(() => createRedactor().redact("some text"), /betterleaks not found on PATH/);
  } finally {
    process.env.PATH = path;
  }
});

test("fails closed on non-zero exit (bad BETTERLEAKS_CONFIG)", async () => {
  process.env.BETTERLEAKS_CONFIG = "/nonexistent/config.toml";
  try {
    await assert.rejects(() => createRedactor().redact("some text"), /betterleaks exited with/);
  } finally {
    delete process.env.BETTERLEAKS_CONFIG;
  }
});

test("caches results, so repeated text is not scanned again", async () => {
  const r = createRedactor();
  await r.redact(`cached ${TOKEN}`);
  await r.redact("cached clean text");
  const path = process.env.PATH;
  process.env.PATH = "/nonexistent"; // any new scan would now fail
  try {
    assert.equal(await r.redact(`cached ${TOKEN}`), "cached [REDACTED]");
    assert.equal(await r.redact("cached clean text"), "cached clean text");
    await assert.rejects(() => r.redact("new text"), /betterleaks not found on PATH/);
  } finally {
    process.env.PATH = path;
  }
  // The failure above was not cached.
  assert.equal(await r.redact("new text"), "new text");
});
