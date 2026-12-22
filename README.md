# pi-sealant

A minimal [pi](https://github.com/earendil-works/pi) extension that scans
messages and tool output with
[betterleaks](https://github.com/betterleaks/betterleaks) before they reach the
LLM and replaces detected secrets with `[REDACTED]`. See [Limits](#limits) for
what is not scanned.

> **Scope:** This is a thin, best-effort wrapper for accidental secret
> exposure. It is not a security boundary against deliberate evasion, and it
> does not attempt to prevent a model from decoding data itself.

## Install

Requires [betterleaks](https://github.com/betterleaks/betterleaks) on `PATH`; it
is not installed automatically.

```sh
pi install npm:pi-sealant
# or try it once:
pi -e npm:pi-sealant
```

From a local checkout:

```sh
pi install .
# or try it once:
pi -e ./index.ts
```

## How it works

A `context` hook runs before every model request on a copy of the conversation.
Text in user messages, tool results, assistant text and tool-call arguments,
bash executions and summaries is piped through `betterleaks redact`. Results are
cached in memory, so only text that has not been seen before is scanned on each
request. The status line shows how many message parts were redacted.

- **Fail closed:** if betterleaks is missing, times out or errors, the run is aborted and nothing is sent.
- **Cache:** keyed by a SHA-256 of the text; original secrets are not stored in it and failed scans are not cached. It is never written to disk. Changes to the betterleaks config apply to already scanned text only after `/reload` or in a new session.
- **Stored session is untouched:** only the outgoing request is redacted.
- The replacement is a fixed `[REDACTED]`, so earlier messages stay byte-identical between turns (prompt cache friendly).

## Configuration

The extension has no settings of its own. Betterleaks reads its usual
environment variables:

| Env var                   | Purpose                                                    |
| ------------------------- | ---------------------------------------------------------- |
| `BETTERLEAKS_CONFIG`      | Path to a config file                                      |
| `BETTERLEAKS_CONFIG_TOML` | Config file content, used if `BETTERLEAKS_CONFIG` is unset |

A custom config replaces the built-in rules. To add to them instead, include:

```toml
[extend]
useDefault = true
```

## Limits

- The system prompt and AGENTS.md are **not** scanned. Keep secrets out of
  them.
- Thinking blocks and images are not scanned (providers validate thinking
  signatures).
- Only secrets matched by betterleaks' rules are caught.
- The model can see that something was redacted.

## Encoding and evasion

Sealant scans the final text present in the conversation context, including
supported tool-call arguments and command strings. It does not decode arbitrary
transformations itself: encoded forms are detected only when betterleaks'
built-in decoders and rules recognize them. A model may also be able to
reconstruct an encoded secret without any further tool output.

### Observed behavior

These manual checks used betterleaks 2.0.3 and a dummy GitHub PAT, with Sealant
disabled and the same `betterleaks redact --whole --no-color --replacement
'[REDACTED]'` arguments as the extension.

| Tested form                                                                             | Observed result |
| --------------------------------------------------------------------------------------- | --------------- |
| Plaintext                                                                               | Redacted        |
| Single-line contiguous hex, including `xxd -p -c 256`                                   | Redacted        |
| Multiline hex, including default wrapped `xxd -p`                                       | Not redacted    |
| Base64, including double-encoded base64                                                 | Redacted        |
| Base64 with interior line wraps                                                         | Not redacted    |
| Percent-encoding and Unicode escapes                                                    | Redacted        |
| `xxd`, `hexdump -C`, and `od` (default, `-c`, `-An -tx1`)                               | Not redacted    |
| Reversed text (`rev`) and interleaved characters (`fold -w1`, spaces, `sed 's/./& /g'`) | Not redacted    |
| Base32, octal escapes, ROT13, and numeric byte representations                          | Not redacted    |
| A token split across separate scans/messages                                            | Not redacted    |

`--whole` buffers one input string; it does not join separate message or
tool-result tasks. A token split by a newline within one input also evaded
detection in this test.

These are sample-specific observations, not general guarantees. Token shape,
line wrapping, configuration, and the betterleaks version can all affect the
result. Images and thinking blocks remain unscanned as described above.

## Future changes

Future work should stay within betterleaks' existing capabilities:

- Track upstream rules and decoders, updating the minimum betterleaks version
  when useful.
- Enable or expose existing flags such as `--max-decode-depth` and
  `--confidence` when they improve coverage.
- Support project-specific formats through the existing `BETTERLEAKS_CONFIG`
  configuration.
- Add regression tests for wrapper behavior and supported betterleaks flags.

Custom decoders or unscramblers, secret registries, command-aware blocking, and
entropy detection are out of scope. They would turn this extension into a
separate detection engine rather than a thin wrapper.

## Tests

`npm test` (Node >= 22.6, needs `betterleaks` installed). The encoding
observations above were manual checks and are not currently part of the
automated test suite.
