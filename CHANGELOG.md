# Changelog

All notable changes to this project are documented in this file.

## [Unreleased]

## New features

- **[Decision judge](docs/configuration.md)** — new `autoMode.decisionJudge` object. A Gemini Decisions model (default `gemini-decision-2`) scores each action first. Low risk is allowed, a near-certain hard-deny or prompt-injection score is blocked, and everything in between goes straight to the detailed generative review. Any failure falls back to the full generative review. The key and base URL live in `~/.pi/agent/secrets/pi-automode.json`, which the agent cannot edit. Default off.
- **[Read-only Bash fast path](docs/configuration.md)** — new `autoMode.readOnlyBashFastPath` setting. Bash lines made only of listed read-only commands skip the review. Default off.
- **Review timing and live settings** — session state records `lastKind` and `lastDurationMs`, and `/automode status` shows decision judge outcomes. A changed global settings file applies from the next prompt.

- **[Fallback classifier models](docs/configuration.md)** — new `autoMode.classifierFallbackModels` list. When the primary classifier model is unavailable (no credentials, retries exhausted, deterministic provider error, malformed output, action too large for its context), the next model runs the full review instead of the action failing closed. A clean verdict is never overturned, cancellation never falls over, and a model that failed sits out for 60 seconds so an outage does not slow every tool call. New `fo:N`/`un:N` status counters (decided by a fallback / every model failed) persist with the session state, and decision log entries record `classifierFailover`.
- **[User-input tools](docs/configuration.md)** — new `autoMode.userInputTools` list. Hosts that let the agent ask the user a structured question through a tool (the answer comes back as a tool result) can name that tool here; its non-error text results enter the classifier transcript as `User (answered via <tool>)` entries, and the classifier policy treats them as direct user instructions. Without this the classifier saw the agent's question but never the user's answer, so an authorization given through such a card was invisible and every risky follow-up action failed closed with `no direct user authorization`. Default empty; entries accumulate across user-owned config sources; shared project config cannot set it.
- **Detailed-stage token budget** — new `autoMode.detailedClassifierMaxTokens` setting (default 1200, minimum 64). Reasoning models that spend hidden reasoning from the completion budget could truncate the detailed decision JSON at the former hard-coded 1200 and fail closed; the budget is now configurable and also feeds the action-size reserve.
- **[Transient classifier retry](docs/configuration.md)** — new `autoMode.classifierRetry` setting (`maxAttempts`, default 3; `baseDelayMs`, default 1000). Retry network errors, timeouts, 5xx responses, stream failures, and `stopReason: "error"` responses with exponential backoff before auto mode fails closed. Authentication, billing, and invalid-request errors still fail closed on the first attempt. OpenRouter shared-pool rate limits wrapped as `insufficient_quota` are treated as transient. Each stage has its own budget, and cancelling the request cancels a pending backoff wait.

## Bug fixes

- **Windows root deletes** — `rm -rf /`, `C:/`, `/c/`, the Git Bash form of the home directory, `~/*`, and the PowerShell and cmd equivalents passed the deterministic hard-deny checks on Windows and depended on the classifier. They are now blocked locally.
- **`PI_CODING_AGENT_DIR`** — the global settings path and the safety-control check now follow a relocated agent directory.
- **Classifier scope: security and system risk only** — The classifier blocked read-only fetches, local draft edits, and user-authorized posts because it judged the content of an outbound campaign. It cited deception, missing disclosure, or platform rules. Core semantics rule 6 now limits risk to harm to the user's machines, data, credentials, accounts, or infrastructure, and to unauthorized or irreversible side effects. Content wording, disclosure, and commercial purpose are the user's decision. Supporting steps are judged on their own effects. Outbound posts still need direct user authorization, and secrets inside content are still exfiltration. The detailed stage must cite the matched rule before it blocks. The built-in hard-deny rule against fabricated or misleading external content is now a narrower rule against forging an approval, review, or passing CI/test result that did not happen to satisfy a merge, release, deploy, or access gate. New prompt examples contrast authorized and unauthorized posts.
- **Fast-stage truncation** — Retry a fast-stage response that is not `0`/`1` or that stops with `length` once before failing closed, in line with the detailed stage. Never trust a digit from a truncated response.

## [1.16.0] - 2026-09-07

## New features

- **[Bounded existing-file authorization](docs/defaults.md#soft_deny)** — Allow user authorization for pre-existing local-file changes that names task, worktree, path scope, and allowed operation. (#32)

## Bug fixes

- **OpenCode classifier routing** — Add OpenCode session headers to every classifier completion path. Preserve Pi's header precedence and exact host matching. (#35)
- **OMP 18 project trust compatibility** — Treat runtimes without `isProjectTrusted()` as untrusted. Prevent startup and configuration commands from throwing. (#34)

## [1.15.0] - 2026-08-28

## Bug fixes

- **OMP 18 classifier compatibility** — Support OMP 18 model registries that lack `complete()` and `getProvider()`. Load the legacy completion API only for these registries. Keep current Pi on its runtime registry path so extension-registered providers remain available. Thanks, @NarryG! (#29)

## [1.14.0] - 2026-08-27

## Bug fixes

- **Classifier stream timeout** — Apply `classifierTimeoutMs` to the full response stream. Provider behavior cannot keep classifier calls pending after the deadline. Parent cancellation remains active. Reject values above the Node.js timer limit. (#30)
- **OS temp-directory deletes** — Stop hard-denying recursive-delete subtrees under `os.tmpdir()` and `/tmp`. On macOS these resolve into `/private/tmp` and `/private/var/folders`, which matched the `/private` system root and blocked every temp cleanup. Deleting a temp root itself stays blocked. (#31)
- **Validated temp-root declarations** — Derive the exempt temp roots only from launcher-declared values that stay safe: reject values such as `/`, empty strings, aliases of `HOME`, `/`, or a system root, and ancestors of `HOME`. Without validation, a malformed `TMPDIR` could disable deterministic denials for protected targets, and a broad `permissions.allow` rule could then allow the action without classifier review. Recompute candidates when the effective tmpdir changes. (#31)

## [1.13.0] - 2026-08-25

## New features

- **Bash AST analysis** — Replace handwritten shell parsing with `unbash`. Permission and hard-deny checks now inspect command structure, nested commands, wrappers, redirects, and malformed input. Bash allow rules require complete structural coverage and fail closed when analysis is unsafe. (#26)
- **Extension-owned global config** — Store global settings at `~/.pi/agent/extensions/pi-automode/config.json`. Migrate the legacy file automatically, preserve a safe fallback after migration errors, and report conflicts through notifications and diagnostics. (#27)

## Bug fixes

- **Conservative permission rules** — Malformed deny and ask patterns block actions. Malformed patterns do not expand allow rules. Permission checks examine each Bash subcommand and normalize whitespace. Path checks resolve symlinks and normalize `file://` and Windows paths. (#22)
- **Recursive deletion hard-deny** — Detect uppercase flags and GNU abbreviations for recursive `rm`, including commands behind `command`, `exec`, and `env`. Parse the `--` delimiter and shell tilde expansion. Protect Linux and macOS system roots without blocking active-home subdirectories, `/opt`, or `/srv`. (#23)
- **Global Pi safety-control paths** — Hard-deny direct writes and edits to `~/.pi/agent/extensions/`, `~/.pi/agent/settings.json`, and `~/.pi/agent/settings/`. Resolve case variants and symlink targets before matching. (#24)
- **Case-insensitive protected paths** — Match protected paths without case distinctions and normalize Unicode spellings. This closes path bypasses on case-insensitive filesystems. (#25)

## [1.12.0] - 2026-08-23

## New features

- **Deterministic permission allows** — Add user-owned `permissions.allow` patterns that skip classifier review after deterministic checks pass. Accepted ask rules still require classifier review. Thank you, @sergeykonkin! (#14)
- **Configurable classifier request timeout** — new `autoMode.classifierTimeoutMs` setting. The default is 20000 ms. The timeout applies to each classifier request. The fast stage and the detailed stage each have their own budget. A request that exceeds the timeout is aborted. Auto mode fails closed and blocks the action.
- **Read-only agent diagnostics** — Add `automode_inspect` tool for status, configuration, defaults, and recent denial metadata. Thank you, @blalor! (#11)

## Bug fixes

- **Reject invalid config values** — Invalid boolean and log config values (e.g. `enabled: 0`, `log.enabled: 1`) are now rejected at merge time instead of being applied with diagnostics only. (#20)
- **Preserve defaults for malformed rule lists** — A malformed `hard_deny` entry like `[42]` no longer strips all built-in hard-deny rules. Malformed entries are rejected and defaults preserved conservatively. (#21)
- **Runtime classifier providers** — Dispatch classifier calls through Pi's runtime model registry so providers registered with `pi.registerProvider()` work immediately. Preserve normalized reasoning and header-only authentication on the temporary simple-completion bridge. (#15)
- **Bounded wildcard matching** — Replace regex-based permission and denied-path globs with a linear-time matcher. Reject oversized patterns and fail closed for oversized runtime inputs. (#19)
- **Complete classifier action input** — Send the exact current tool input to both classifier stages in a dedicated message. Block the action if it cannot fit without truncation. (#17)
- **Path policy normalization** — Use Pi-compatible resolution for file-tool paths, including file URLs, `@` and tilde aliases, and read fallback names. Enforce denied paths across omitted and recursive search scopes and both sides of symlink aliases. (#18)
- **Project config trust gate** — Ignore `.pi/automode.local.json` and `.pi/automode.json` until Pi trusts the project. Apply the trust gate during startup and config reloads. (#16)
- **In-memory observability logs** — Write logs to an extension-owned directory (`~/.pi/agent/extensions/pi-automode/logs/`) instead of the launching project directory. Thanks, @HerbertGao! (#13)

[Unreleased]: https://github.com/czottmann/pi-automode/compare/v1.16.0...HEAD
[1.16.0]: https://github.com/czottmann/pi-automode/compare/v1.15.0...v1.16.0
[1.15.0]: https://github.com/czottmann/pi-automode/compare/v1.14.0...v1.15.0
[1.14.0]: https://github.com/czottmann/pi-automode/compare/v1.13.0...v1.14.0
[1.13.0]: https://github.com/czottmann/pi-automode/compare/v1.12.0...v1.13.0
[1.12.0]: https://github.com/czottmann/pi-automode/compare/v1.11.0...v1.12.0
