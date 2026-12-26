# pi-sealant

A minimal [Pi](https://github.com/earendil-works/pi) extension that scans the
system prompt, messages and tool output with
[betterleaks](https://github.com/betterleaks/betterleaks) before they reach the
LLM and replaces detected secrets with `[REDACTED]`.

It is deliberately just a thin wrapper around betterleaks. It catches secrets
that end up in the context by accident; it will not stop a model that is trying
to get around it. See [Limitations](#limitations) for what is not scanned and
for known bypasses.

## Install

Requires Pi 0.87.0 or newer, and
[betterleaks](https://github.com/betterleaks/betterleaks) on `PATH`; it is not
installed automatically.

```sh
pi install npm:pi-sealant
# or try it once:
pi -e npm:pi-sealant
```

## How it works

The extension subscribes to these events:

- **`session_start`:** runs a smoke test, which checks that a sample GitHub token
  in a message gets redacted. If betterleaks does not work, you are warned that
  all requests will be blocked. If later requests succeed anyway, the status line
  still says that the smoke test failed. If betterleaks works but does not redact
  the token, you get a warning, which also stays in the status line, and nothing
  is blocked.
- **`context_with_system`:** runs before every agent request, on a copy of the
  conversation, and pipes the following through `betterleaks redact`:
  - system prompt (including AGENTS.md)
  - user messages
  - tool results
  - assistant text and tool-call arguments (each argument together with its key
    name, as `key: value`, so rules that look for words like `password` apply)
  - bash executions
  - summaries
- **`session_before_compact`:** redacts the input of compaction, which skips
  `context_with_system`. The hook cannot rewrite custom `/compact` instructions,
  so if they contain a secret, the compaction is cancelled.
- **`session_before_tree`:** does the same for `/tree` branch summaries.

Other behavior:

- **Fail closed:** if betterleaks is missing, times out or errors, the run,
  compaction or branch summary is cancelled and nothing is sent.
- **Cache:** only text not seen before is scanned. Results are cached in memory,
  keyed by a SHA-256 of the text, so original secrets are not stored in the
  cache. It is never written to disk. Changes to the betterleaks config apply to
  already scanned text only after `/reload` or in a new session.
- **Unrecognized types:** if a newer Pi adds a message role, session entry type
  or content block type, all its strings are scanned and you are warned once.
- **Stored session is untouched:** only the outgoing request is redacted.
- **Fixed placeholder:** secrets become `[REDACTED]`, so earlier messages stay
  byte-identical between turns (prompt cache friendly).
- **Status line:** shows how many message parts were redacted. If scanning takes
  more than a moment, such as when resuming a long session, it shows
  `sealant: scanning…` until the scan ends.

## Configuration

The extension has no settings of its own. To configure betterleaks, point
`BETTERLEAKS_CONFIG` to a config file.

A config that defines its own rules replaces the default ones. To keep the
defaults and add to them, set `useDefault = true`:

```toml
[extend]
useDefault = true

[[rules]]
id = "internal-token"
regex = '''internal-[0-9]{8}'''
```

## Limitations

- Only secrets matched by betterleaks' rules are caught.
- The following is not scanned:
  - images
  - thinking blocks (providers validate thinking signatures)
  - tool definitions
  - anything another extension adds or changes after the scan, including a
    system prompt replaced through `before_agent_start`
  - requests that other extensions send to a model themselves
  - the session summary the model writes for Pi's `/bug` command
- The model can see that something was redacted.
- The model sees `[REDACTED]` in place of a secret, so if it rewrites a whole
  file it has read, such as `.env`, it can overwrite the real secret with the
  placeholder. Sealant does not prevent this. `.env` files are usually not in
  git, so keep a backup, and check what changed after such a rewrite.
- There are many ways to bypass this extension if that is the goal, as the next
  section shows.

### Working bypasses

Sealant detects secrets by pattern matching on text, so a transformed secret can
slip through unless betterleaks' built-in decoders recognize the encoding. The
model may then decode it on its own, without any further tool output.

| Tested form                                                                             | Observed result |
| --------------------------------------------------------------------------------------- | --------------- |
| Reversed text (`rev`) and interleaved characters (`fold -w1`, spaces, `sed 's/./& /g'`) | Not redacted    |
| `xxd`, `hexdump -C`, and `od` (default, `-c`, `-An -tx1`)                               | Not redacted    |
| Multiline hex, including default wrapped `xxd -p`                                       | Not redacted    |
| Base64 with interior line wraps                                                         | Not redacted    |
| Base32, octal escapes, ROT13, and numeric byte representations                          | Not redacted    |
| A token split across separate scans/messages                                            | Not redacted    |
| Plaintext                                                                               | Redacted        |
| Single-line contiguous hex, including `xxd -p -c 256`                                   | Redacted        |
| Base64, including double-encoded base64                                                 | Redacted        |
| Percent-encoding and Unicode escapes                                                    | Redacted        |

This list is not exhaustive: other transformations can get through too.

These manual checks used betterleaks 2.0.3 and a dummy GitHub PAT, with Sealant
disabled and the same `betterleaks redact --whole --no-color --replacement
'[REDACTED]'` arguments as the extension.

## Development

To install from a local checkout:

```sh
pi install .
# or try it once:
pi -e ./src/index.ts
```

### Tests

`npm test` (Node >= 22.19, needs `betterleaks` installed). The encoding
observations above were manual checks and are not currently part of the
automated test suite.

`npm run typecheck` checks the types against Pi's (run `npm install` first).

CI runs `npm test` and `npm run typecheck` against Pi 0.87.0 and the latest
version.
