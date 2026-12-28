# Changelog

Notable changes for users of pi-sealant. The format is based on
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [0.2.2]

### Changed

- The status line now starts with `🪠 sealant:` instead of `Sealant:`.

## [0.2.1]

### Fixed

- `typebox`, which Sealant imports and Pi provides, is now declared as a peer
  dependency. Redaction works the same as before.

## [0.2.0]

Sealant has been rewritten from scratch. Installation and configuration stay the
same.

### Added

- Tool definitions are now redacted too.

### Changed

- If betterleaks is missing or can't be run at startup, Sealant now shuts Pi
  down. Before, Pi stayed open and every request was blocked. To use Pi without
  betterleaks, disable Sealant.
- If Pi sends a type of message or content that Sealant doesn't know, the request
  is now blocked. Before, unknown content was scanned as well as possible, and
  unknown messages were sent unscanned. After a Pi update, you may need to update
  Sealant too.
- The status line now counts redacted secrets (`Sealant: on, 2 secrets redacted`)
  instead of message parts.
- `Sealant: scanning…` is now shown for every scan, not just slow ones. Pi's UI
  freezes during a scan, so Esc doesn't cancel it.
- The whole conversation is scanned again on every request, as results are no
  longer cached. Changes to the betterleaks config therefore apply right away,
  without `/reload`.
- With a custom betterleaks config, texts are now scanned together instead of one
  by one. This is faster, but rules anchored to the start or end of the whole text
  (`\A`, `\z`) can miss secrets.

### Removed

- Tool-call arguments are no longer scanned together with their names. Rules that
  need a nearby word such as `password` may miss a secret that is passed as an
  argument on its own.

### Fixed

- A hung betterleaks process that ignores the normal stop signal is now killed
  after 10 seconds, instead of blocking the request indefinitely.

### Known issues

Both only affect the status line, not what is redacted:

- After a failed scan, the status line keeps showing `Sealant: ERROR` even if later
  requests succeed. It clears in a new session or after `/reload`.
- Text cut off in the middle of an emoji, such as truncated output, is counted as
  a redacted secret.

[0.2.1]: https://github.com/nickto/pi-sealant/compare/v0.2.0...v0.2.1
[0.2.0]: https://github.com/nickto/pi-sealant/compare/v0.1.3...v0.2.0
