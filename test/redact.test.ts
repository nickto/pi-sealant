import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRedactor, SEPARATOR } from "../src/redact.ts";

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

// Dummy secrets of a few other kinds, split so secret scanners don't flag them.
const SLACK = "xox" + "b-1234567890-1234567890123-aB3dE5fG7hJ9kL1mN3pQ5rS7";
const PASSWORD = "password: " + "Zq7!vR2#kP9wLm4x";

// Run `fn` with this script as the betterleaks found first on PATH. `$DIR` in
// the script is its directory.
async function withScanner(script: string, fn: (dir: string) => Promise<void>) {
  const path = process.env.PATH;
  const dir = await mkdtemp(join(tmpdir(), "sealant-"));
  try {
    const bin = join(dir, "betterleaks");
    await writeFile(bin, `#!/bin/sh\nDIR='${dir}'\n${script}\n`);
    await chmod(bin, 0o755);
    process.env.PATH = `${dir}:${path}`;
    await fn(dir);
  } finally {
    process.env.PATH = path;
    await rm(dir, { recursive: true, force: true });
  }
}

const singly = (texts: string[]) => {
  const r = createRedactor();
  return Promise.all(texts.map((t) => r.redact(t)));
};

test("redacts many texts like single scans, with far fewer processes", async () => {
  const texts = Array.from({ length: 50 }, (_, i) => `text ${i}\n`);
  texts[0] = `token ${TOKEN}`;
  texts[20] = PASSWORD;
  texts[30] = texts[31] = `slack ${SLACK}`;
  texts[40] = "  \n";
  texts[49] = TOKEN;
  const want = await singly(texts);
  // Log each start, then run the real betterleaks.
  const real = execFileSync("which", ["betterleaks"]).toString().trim();
  await withScanner(`echo >> "$DIR/starts"\nexec '${real}' "$@"`, async (dir) => {
    const r = createRedactor();
    assert.deepEqual(await r.redactMany(texts), want);
    const starts = async () => (await readFile(join(dir, "starts"), "utf8")).length;
    // One joined scan, then one for each distinct text with a secret.
    assert.equal(await starts(), 5);
    assert.deepEqual(await r.redactMany(texts), want);
    assert.equal(await starts(), 5);
  });
});

test("joining texts does not hide a secret behind its neighbour", async () => {
  const key = "-----BEGIN " + "PRIVATE KEY-----";
  const block = `${key}\n${"bm90IGEgcmVhbCBrZXk".repeat(5)}\n-----END ${"PRIVATE KEY-----"}`;
  // An unclosed key whose match, running into the next one, would be allowlisted.
  const open = `${key} abcdefghijklmnopqrstuvwxyz`;
  const base64 = (s: string) => Buffer.from(s).toString("base64");
  for (const texts of [
    ["password:", TOKEN, "api_key =", PASSWORD, 'x = "', SLACK, "path \\", TOKEN + "x", "gitleaks:allow", `a ${TOKEN}`],
    [open, block],
    [base64(open), base64(block)],
    // This rule accepts the end of the text after the URL, but not a newline.
    ["https://deadbeef:aaaaaaaa" + "@gems.contribsys.com", "clean"],
    [base64("https://deadbeef:aaaaaaaa" + "@gems.contribsys.com"), "clean"],
  ]) {
    const want = await singly(texts);
    assert.notDeepEqual(want, texts);
    assert.deepEqual(await createRedactor().redactMany(texts), want);
  }
});

test("redacts a text that contains the batch separator", async () => {
  const texts = [`a ${TOKEN}${SEPARATOR}b ${TOKEN}`, "clean", `c${SEPARATOR}d`, TOKEN];
  assert.deepEqual(await createRedactor().redactMany(texts), [
    `a [REDACTED]${SEPARATOR}b [REDACTED]`,
    "clean",
    `c${SEPARATOR}d`,
    "[REDACTED]",
  ]);
});

test("applies anchored custom rules to each text on its own", async () => {
  const saved = process.env.BETTERLEAKS_CONFIG;
  const dir = await mkdtemp(join(tmpdir(), "sealant-"));
  try {
    const file = join(dir, "config.toml");
    await writeFile(file, `[[rules]]\nid = "anchored"\nregex = '''^tok-[0-9]{8}$'''\n`);
    process.env.BETTERLEAKS_CONFIG = file;
    const out = await createRedactor().redactMany(["tok-12345678", "tok-23456789", "tok-34567890"]);
    assert.deepEqual(out, ["[REDACTED]", "[REDACTED]", "[REDACTED]"]);
  } finally {
    if (saved === undefined) delete process.env.BETTERLEAKS_CONFIG;
    else process.env.BETTERLEAKS_CONFIG = saved;
    await rm(dir, { recursive: true, force: true });
  }
});

test("a failing batch scan rejects and caches nothing", async () => {
  const r = createRedactor();
  await withScanner("exit 1", async () => {
    await assert.rejects(() => r.redactMany(["one", `two ${TOKEN}`]), /betterleaks exited with 1/);
  });
  assert.deepEqual(await r.redactMany(["one", `two ${TOKEN}`]), ["one", "two [REDACTED]"]);
});

test("a scan that exceeds the timeout rejects", async () => {
  await withScanner("exec sleep 3", async () => {
    const start = Date.now();
    await assert.rejects(() => createRedactor({ timeoutMs: 200 }).redact("some text"), /betterleaks exited with SIGTERM/);
    assert.ok(Date.now() - start < 2000);
  });
});

test("a scan that returns nothing rejects", async () => {
  await withScanner("cat > /dev/null", async () => {
    await assert.rejects(() => createRedactor().redact("some text"), /betterleaks returned no output/);
  });
});

test("a long encoded-looking run inside a text does not stall", async () => {
  const start = Date.now();
  const texts = ["A".repeat(100_000) + "\n", "short"];
  assert.deepEqual(await createRedactor().redactMany(texts), texts);
  assert.ok(Date.now() - start < 5000);
});
