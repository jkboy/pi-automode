# Configuration

The extension follows the documented Claude Code configuration model where Pi supports it.

It reads `autoMode` only from Pi-owned configuration sources:

- `~/.pi/agent/extensions/pi-automode/config.json`
- `.pi/automode.local.json` for trusted projects
- `PI_AUTOMODE_SETTINGS_JSON`

At startup, pi-automode moves a legacy `~/.pi/agent/automode.json` file to the new global path. If both files exist, it uses the new file and reports the conflict. If migration fails, it uses the legacy file for that session and reports the error.

It does not read project configuration until Pi trusts the project. For an untrusted project, it ignores `.pi/automode.local.json` and `.pi/automode.json`. `/automode config` reports each ignored file that exists.

Shared project `.pi/automode.json` cannot weaken auto mode. For a trusted project, it can add `permissions.deny` and `permissions.ask` rules.

The shared file cannot set `autoMode` or add `permissions.allow` rules. If the file contains `permissions.allow`, `/automode config` reports a diagnostic.

To disable pi-automode for the current project, create or edit `.pi/automode.local.json`:

```json
{
  "autoMode": {
    "enabled": false
  }
}
```

This file is project-local. Pi reads it only after project trust. Do not commit this file. Shared project `.pi/automode.json` cannot disable auto mode.

Set a global default classifier model in `~/.pi/agent/extensions/pi-automode/config.json`. For a trusted project, override it in `.pi/automode.local.json`.

`classifierReasoningLevel` requests `low`, `medium`, `high`, `xhigh`, or `max` reasoning for both classifier stages. If the key is absent, pi-automode sends no reasoning preference. The server then selects the level.

Pi AI clamps an unsupported value to the nearest level that the selected model supports. A model without reasoning support resolves to `off`. `low` matches the reasoning effort of Codex Auto Review.

Higher levels can use all 512 or 1200 stage tokens before they produce visible output. In this case, the classifier fails closed. If truncation occurs before the required `0` or `1` digit, increase `fastClassifierMaxTokens`. The default is 512, and the minimum is 16. If the detailed stage reports `Classifier response was truncated before producing valid decision JSON`, increase `detailedClassifierMaxTokens`. The default is 1200, and the minimum is 64. Reasoning models that bill hidden reasoning against the completion budget usually need several thousand tokens here.

`classifierTimeoutMs` limits each classifier request in milliseconds. The default is 20000, and the minimum is 1000. The fast and detailed stages have separate budgets.

If a request stalls or exceeds its budget, pi-automode aborts it. A timeout counts as a transient failure and follows the `classifierRetry` policy below. When no retry remains, auto mode fails closed and blocks the action.

`classifierRetry` controls how pi-automode retries transient classifier failures such as network errors, timeouts, 5xx responses, and stream failures. It is an object with two integer fields. `maxAttempts` is the total number of completion attempts per stage. The default is 3, and the minimum is 1, which disables transient retries. `baseDelayMs` is the wait after the first failure in milliseconds. The default is 1000, and the minimum is 0. Each further wait doubles the previous one. With the defaults, the worst case adds about 3 seconds to a stage.

Deterministic failures do not retry. These include authentication and permission errors, billing or quota exhaustion, and invalid requests. Auto mode fails closed on the first such error. Proxy gateways such as OpenRouter can report a temporary upstream rate limit with a quota-flavored code; pi-automode treats a payload that says the condition is temporary as transient and retries it. Cancelling the request also cancels a pending backoff wait, and auto mode fails closed.

Malformed classifier output is retried once without a backoff wait. This covers a fast-stage response that is not `0` or `1`, a truncated response, and detailed-stage output that is not valid decision JSON. This retry budget is separate from `classifierRetry`.

`classifierFallbackModels` is an ordered list of `provider/model-id` strings that stand in when the primary classifier model is unavailable. A model is unavailable when it has no credentials or is not registered, when its transient retries are exhausted, when it fails with a deterministic error such as 401, 400, 404, or quota exhaustion, when its malformed-output retry is exhausted, or when the exact action does not fit its context window. The next model then runs the full two-stage review with its own `classifierRetry` budget. A clean verdict, allow or block, is final: a fallback is never asked to overturn it. Cancelling the request never falls over.

Choose a fallback on a different provider or gateway than the primary. A fallback behind the same relay fails together with the primary. When every model is unavailable, auto mode fails closed with one reason that names each model and why it failed.

A model that proves unavailable moves to the back of the order for 60 seconds, so an outage costs one probe per minute instead of one per tool call. It returns to its configured position once the cooldown lapses or it succeeds. With a fallback configured, lower `classifierRetry.maxAttempts` (for example to 2): retries only help a brief blip, and the fallback covers a real outage.

The status line shows `fo:N` for classifications decided by a fallback and `un:N` for classifications where every model failed. `/automode status` reports the same counters and lists the fallbacks. With `log.enabled`, decision entries carry `classifierFailover` (the models that were unavailable) and the model that actually decided; classifier I/O attempts carry their `model`. A later scope's `classifierFallbackModels` replaces the earlier scope's list.

`decisionJudge` adds a first pass that scores each action with the Gemini Decisions API before any generative model runs. It is an object with three fields: `enabled` (default `false`), `model` (default `gemini-decision-2`), and `timeoutMs` (default 5000, minimum 1000). The endpoint returns probabilities for seven fixed questions and no text, so it cannot truncate or emit malformed JSON.

| Scores | Result |
| --- | --- |
| Every risk is low, or the user directly authorized a soft-deny risk | Allow. No generative model runs. |
| `hard_deny` or `prompt_injection` is at least 85% | Block. No second model can reopen it. |
| Anything in between | The generative classifier decides. It starts at the detailed stage, because the 0/1 stage would only repeat the flag. |
| No usable answer (no key, timeout, quota, HTTP error, action over 32,000 characters) | The generative classifier runs its full two-stage review. |

A failure never allows an action. After a failure the first pass sits out for 60 seconds, for the shorter delay the server asks for, or for 15 minutes when a daily quota is spent. A changed key, base URL, or model ends the wait. A rejected key or model shows one warning every 30 minutes at most.

The API key and the base URL are not settings. Store both in `~/.pi/agent/secrets/pi-automode.json`, so no configuration source can send the key to another host:

```json
{ "decisionJudge": { "apiKey": "...", "baseUrl": "https://generativelanguage.googleapis.com" } }
```

`baseUrl` is optional. Pi-automode reads the file for each action, so a new key applies at once. It hard-denies agent edits to this file.

The request contains the policy, the working directory, a short transcript, and the exact action. Google uses content sent with an unpaid key to improve its products, and human reviewers may read it. Use a key from a project with billing enabled for private work.

`readOnlyBashFastPath: true` allows Bash commands that only read without a review. The default is `false`. Every command in the line must be on a fixed list (such as `git status`, `git diff`, `grep`, `ls`, `cat`, `sed -n 1,20p`) with arguments that cannot write a file or start a program. Variables, substitutions, loops, file redirects, leading assignments, program paths, and names that suggest credentials still go to review. The tier runs after permission rules, hard-deny checks, and path denials. An accepted ask rule disables it for that call. Unlike `"allow": ["bash(git branch*)"]`, it does not cover `git branch -D main`.

Pi-automode reloads the global settings file at the start of a prompt when the file has changed.

`allowInsideWorkingDirectory` adds a deterministic allow tier for the file tools. The default value is `false`. The file tools are `read`, `write`, `edit`, `grep`, `find`, and `ls`.

The value `allowInsideWorkingDirectory: true` allows access to paths inside the working directory without classifier review. Pi-automode sends access to outside paths to the classifier. This rule also applies to read calls.

This tier takes precedence over `classifyReadOnlyTools`. If both configuration fields are enabled, pi-automode still allows in-tree file access locally. `classifyReadOnlyTools: true` does not change this behavior.

Protected in-tree targets do not use this allow tier. Writes and edits to `.git/hooks`, `.pi` controls, shell profiles, and configuration files still reach the classifier.

`deniedPaths` is a list of path glob patterns. The default list is `[]`. A matching pattern blocks a file-tool call before classifier review or an allow tier.

Patterns support `~`, `$HOME`, and `${HOME}` expansion. The `*` wildcard matches all characters, including `/`. Thus, `**/id_rsa` matches a private key at any depth.

Each pattern can contain at most 4,096 UTF-16 code units. Pi-automode matches the typed path and its symlink-resolved form. It also resolves the fixed path prefix of each pattern. Thus, a symlink alias cannot bypass a denied target.

If a recursive `grep` or `find` scope can contain a denied path, pi-automode blocks the call. A broad pattern such as `*.env` blocks these tools for every directory scope.

A matching path blocks the call without classifier review or an override. The list applies only to file tools. The classifier governs `bash` path access. Both keys use the normal scalar and array precedence.

`allowInsideWorkingDirectory` uses scalar precedence: global, then project-local, then `PI_AUTOMODE_SETTINGS_JSON`. `deniedPaths` entries accumulate across these configuration sources.

Shared project `.pi/automode.json` cannot set either field. Omitting either field at a higher-precedence source does not clear a lower-source value.

Example:

```json
{
  "autoMode": {
    "classifierModel": "provider/model-id",
    "classifierFallbackModels": ["other-provider/model-id"],
    "classifierReasoningLevel": "low",
    "decisionJudge": { "enabled": false, "model": "gemini-decision-2", "timeoutMs": 5000 },
    "readOnlyBashFastPath": false,
    "classifyReadOnlyTools": false,
    "fastClassifierMaxTokens": 512,
    "detailedClassifierMaxTokens": 1200,
    "classifierTimeoutMs": 20000,
    "classifierRetry": { "maxAttempts": 3, "baseDelayMs": 1000 },
    "allowInsideWorkingDirectory": false,
    "deniedPaths": [],
    "userInputTools": [],
    "maxUserTranscriptTokens": 4000,
    "maxToolTranscriptTokens": 4000,
    "environment": [
      "$defaults",
      "Source control: github.example.com/acme-corp and all repos under it",
      "Trusted internal domains: *.corp.example.com, git.example.com",
      "Trusted cloud buckets: s3://acme-dev-artifacts, gs://acme-ci-cache",
      "Key internal services: staging deploy API at deploy.corp.example.com"
    ],
    "allow": ["$defaults"],
    "protectedPaths": ["$defaults"],
    "soft_deny": ["$defaults"],
    "hard_deny": [
      "$defaults",
      "Never send repository contents to third-party code-review APIs"
    ]
  },
  "permissions": {
    "deny": ["bash(rm -rf *)"],
    "ask": ["bash(git push *)"],
    "allow": ["bash(git status*)", "example-extension-tool"]
  }
}
```

`maxUserTranscriptTokens` and `maxToolTranscriptTokens` are approximate budgets for each category. Both default to 4000 and accept integers of at least 32.

`userInputTools` lists tool names whose results are the user's own answers. Some hosts register a tool that shows the user a structured question and returns the chosen option as the tool result. Without this list the classifier sees the agent's question (a tool call) but never the answer (a tool result), so an authorization the user gave through such a card does not exist for the classifier and every risky follow-up action is blocked with `no direct user authorization`. Listed tools have their non-error text results rendered as `User (answered via <tool>)` entries inside the user transcript budget; the classifier policy treats these entries as direct user instructions. The default list is empty. Entries accumulate across user-owned configuration sources; shared project `.pi/automode.json` cannot set it. Only list tools whose result is produced by the host from the user's input, never a tool whose result comes from a model, a file, or the network.

Pi-automode does not support the former `maxTranscriptLines` field. Evidence selection now uses token budgets instead of line counts.

## Ask-user tools and explicit authorization

Classifier evidence includes normal user messages and assistant tool-call inputs. It excludes assistant prose and all tool results. This exclusion includes answers from ask-user tools such as `@vanillagreen/pi-questions`.

Selecting "Yes" in that tool helps the agent select its next action. Pi-automode does not treat the result as authorization to override a soft deny.

Send the authorization as a normal chat message. Then the agent can retry the action. Tool results remain excluded because they can contain untrusted or prompt-injected content.

## `$defaults`

See [Defaults and rule-list behavior](defaults.md) for built-in `environment`, `allow`, `protectedPaths`, `soft_deny`, and `hard_deny` entries. The document also explains replacement behavior after omission of `$defaults`.

## Observability logging

Auto mode can write a JSONL observability log for decisions and classifier usage. Persisted sessions use a sidecar next to the Pi session file. In-memory sessions use a global application directory. Logging is off by default.

```json
{
  "autoMode": {
    "log": {
      "enabled": true,
      "classifierIo": false
    }
  }
}
```

With logging enabled, persisted-session sidecars also contain ccusage-compatible entries for every classifier response. When `classifierIo` is off, `ccusage pi` still reports a separate `-pi-automode` session. In-memory logs use the same entry shape but live outside the normal Pi session tree.

See [Observability logging](observability-logging.md) for the log file location, entry schema, and the `classifierIo` privacy tradeoff. Run `/automode config` to see the resolved log file path.

## Permission patterns

Permission patterns use Pi tool names. Examples include `bash(...)`, `write(...)`, `edit(...)`, and `read(...)`. The parser accepts capitalized names such as `Bash(...)`. The documented form is lowercase because Pi tool names are lowercase.

`permissions.allow` is a deterministic allow tier. The default list is `[]`. A matching rule skips classifier review.

Use this tier for a narrow command such as `bash(git status*)`. You can also use it for a side-effect-free extension or MCP tool.

The matcher understands primary arguments for `bash`, the file tools, and `grep`. For file tools, it uses the resolved `input.path`. For `grep`, it uses `input.pattern`.

For `bash`, pi-automode parses `input.command` with `unbash`. Deny and ask rules inspect each executable command in the Bash syntax tree. This includes pipelines, logical chains, compound commands, substitutions, and literal scripts passed to `bash -c`, `sh -c`, or `eval`. The analysis also follows these literal shell scripts through transparent `command`, `exec`, and `env` dispatch.

The matcher normalizes whitespace between Bash tokens. It preserves whitespace and quoting inside each token. Thus, `bash(git push*)` matches `git  push origin main`. Quoted operators do not create extra commands.

A Bash allow decision requires coverage for each executable command. A multi-command pattern must match the same AST structure and operators. This structure check also applies to one command inside a group, wrapper, control structure, or background statement. Separate single-command patterns only cover top-level foreground chains and plain pipelines. Other supported structure requires one matching structural pattern. A multi-command pattern must match the same number of commands in the same order. Each pattern command must match its corresponding input command. One wildcard cannot hide an additional command or a different operator.

A redirect requires explicit coverage in the allow pattern. The redirect operator, file descriptor, variable name, and target pattern must match. Here-documents and dynamic redirect targets continue to the classifier. Parser errors, dynamic command names, and dynamic wrapper scripts cannot use `permissions.allow`.

Control nodes with unrepresented semantic values cannot use `permissions.allow`. This includes loops, functions, coprocesses, case statements, test commands, and arithmetic commands. These scripts continue to the classifier.

Pi-automode does not execute shell expansions. It cannot resolve aliases, variables, generated scripts, or dynamic `eval` input. These calls continue to the classifier unless a deterministic rule blocks them.

For other tools, the matcher uses the serialized input object. Use a bare tool name for an MCP or extension tool. For example, `example-extension-tool` matches every call to that tool.

The providing extension or MCP server defines the Pi tool name. Pi-automode does not need a predefined list.

A match skips only the classifier call. It cannot skip `permissions.deny`, deterministic hard-deny checks, `deniedPaths`, or protected-path controls. An accepted `permissions.ask` rule also takes precedence. After confirmation, the call continues through deterministic checks and then reaches the classifier. It cannot use `permissions.allow`, the inside-working-directory tier, or the read-only fast path.

Pi-automode reads `permissions.allow` only from global configuration, trusted `.pi/automode.local.json`, and `PI_AUTOMODE_SETTINGS_JSON`. Shared `.pi/automode.json` cannot add allow rules.

A pattern can contain at most 4,096 UTF-16 code units. Bash analysis accepts at most 1,048,576 UTF-16 code units. A longer Bash input is blocked before parsing.

For other allow matching, an input can contain at most 1,048,576 UTF-16 code units. A longer input returns no match. Deny and ask patterns match the same oversized input so that they fail closed.

`write` and `edit` calls whose resolved target is a protected path are never covered by `permissions.allow`. This includes protected targets reached through symlink aliases.
