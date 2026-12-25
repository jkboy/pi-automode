import type { BashAnalysis, BashCommandAnalysis } from "./bash.ts";

/**
 * Deterministic allow tier for Bash commands that only read.
 *
 * Every command in the line must be on this list, with arguments that cannot
 * write a file or start another program. Anything unknown goes to the
 * classifier: a missing entry costs one review, a wrong entry skips one.
 */

/** Commands that cannot write or execute through any argument. */
const READ_ONLY = new Set([
  "basename", "cat", "cd", "cmp", "column", "cut", "df", "diff", "dirname",
  "du", "echo", "egrep", "fgrep", "grep", "head", "ls", "md5sum",
  "netstat", "nl", "printf", "pwd", "readlink", "realpath", "rev", "seq",
  "sha256sum", "sleep", "stat", "tac", "tail", "tasklist", "test", "tr",
  "true", "type", "wc", "which", "whoami",
]);

const GIT_READ = new Set([
  "blame", "cat-file", "check-ignore", "count-objects", "describe", "diff",
  "diff-files", "diff-index", "diff-tree", "for-each-ref", "grep", "log",
  "ls-files", "ls-tree", "merge-base", "name-rev", "rev-list", "rev-parse",
  "shortlog", "show", "show-ref", "status",
]);
/**
 * Git options that write a file or run a helper program. Git and GNU tools
 * accept any unambiguous abbreviation (`--outp=x`), so match shortest prefixes.
 */
const GIT_UNSAFE = /^(?:-O|--(?:ou|op|ext|textc|filt|exe|up|rec|config))/;

/** Commands that are read-only except for specific arguments. */
const GUARDED: Record<string, (args: string[]) => boolean> = {
  // A bare operand or -s sets the clock.
  date: (args) =>
    args.every((arg, index) =>
      /^(?:\+|-u$|-R$|-I|-d|-r$|--(?:utc|iso-8601|rfc-|date=))/.test(arg) ||
      /^-[dr]$/.test(args[index - 1] ?? "")
    ),
  file: (args) => !args.some((arg) => /^(?:-[a-zA-Z]*C|--c)/.test(arg)),
  find: (args) =>
    !args.some((arg) => /^-(?:exec|execdir|ok|okdir|delete|fprint|fprint0|fprintf|fls)$/.test(arg)),
  git: isReadOnlyGit,
  // `env` and `$ENV` print every environment variable; -f hides the program.
  jq: (args) =>
    !args.some((arg) => /\benv\b|\$ENV|^-[a-zA-Z]*f|^--from-file/.test(arg)),
  rg: (args) => !args.some((arg) => /^--(?:pre|hostname-bin)(?:=|$)/.test(arg)),
  // GNU sed scripts can write files (w) and run commands (e); accept line ranges only.
  sed: (args) =>
    args.includes("-n") &&
    !args.some((arg) => arg.startsWith("-") && arg !== "-n") &&
    /^[\d,$;p\s]+$/.test(args.find((arg) => arg !== "-n") ?? ""),
  sort: (args) =>
    !args.some((arg) => /^(?:-[a-zA-Z]*[oT]|--(?:o|co|te))/.test(arg)),
  // A second operand is an output file.
  uniq: (args) => args.filter((arg) => !arg.startsWith("-")).length <= 1,
};

function isReadOnlyGit(args: string[]): boolean {
  let index = 0;
  while (args[index]?.startsWith("-")) {
    if (args[index] === "-C") index += 2;
    else if (args[index] === "--no-pager") index += 1;
    else return false; // `-c` can define an alias that runs anything.
  }
  const rest = args.slice(index + 1);
  if (rest.some((arg) => GIT_UNSAFE.test(arg))) return false;
  const subcommand = args[index] ?? "";
  if (GIT_READ.has(subcommand)) return true;
  if (subcommand === "branch") {
    return rest.every((arg) => /^(?:-a|-r|-v|-vv|--list|--show-current)$/.test(arg));
  }
  return subcommand === "stash" && rest[0] === "list";
}

/**
 * Reading these can expose credentials, so the classifier decides. A UNC path
 * also counts: opening one sends the Windows login to that host.
 */
const SENSITIVE =
  /(?:^|[\s'"=])(?:\/\/|\\\\)[^\s\/\\]|\/environ\b|(?:^|[\s'"`/\\=,:])\.(?:ssh|aws|gnupg|pi|pi-web|claude|env|npmrc|netrc|git-credentials|docker|kube)|credential|token|secret|passw|cookie|login data|api_?key|id_rsa|id_ed25519|authorized_keys|appdata|auth\.json|models\.json/i;

const PLAIN_STRUCTURE =
  /^(?:script:|node:Statement:foreground:|node:Command:|node:AndOr:|node:Pipeline:plain:plain:|redirect:)/;

function isReadOnlyCommand(command: BashCommandAnalysis): boolean {
  // `dynamic` covers unquoted and quoted expansions: they could become options.
  if (command.dynamic || command.dynamicShellScript || !command.name) return false;
  // A leading assignment can change which program runs, and a path can name a
  // different program that shares the basename.
  if (/[=\\/]/.test(command.words[0] ?? "")) return false;
  for (const redirect of command.redirects) {
    if (redirect.heredoc || redirect.targetDynamic) return false;
    const discards = redirect.target === "/dev/null" || /^[12]$/.test(redirect.target ?? "");
    if (redirect.operator.includes(">") && !discards) return false;
  }
  return READ_ONLY.has(command.name) ||
    (Object.hasOwn(GUARDED, command.name) && GUARDED[command.name]!(command.args));
}

export function isReadOnlyBash(analysis: BashAnalysis): boolean {
  return analysis.errors.length === 0 &&
    analysis.commands.length > 0 &&
    analysis.allowStructureSafe &&
    !SENSITIVE.test(analysis.source) &&
    analysis.structure.every((token) => PLAIN_STRUCTURE.test(token)) &&
    // Redirects outside a command (e.g. on a group) are not covered above.
    analysis.redirects.length ===
      analysis.commands.reduce((count, command) => count + command.redirects.length, 0) &&
    analysis.commands.every(isReadOnlyCommand);
}
