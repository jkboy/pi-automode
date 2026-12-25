import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

export type ClassifierReasoningLevel =
  | "low"
  | "medium"
  | "high"
  | "xhigh"
  | "max";

export type EffectiveClassifierReasoningLevel =
  | "off"
  | "minimal"
  | ClassifierReasoningLevel;

export type ClassifierReasoning =
  | { mode: "server-default" }
  | {
    mode: "explicit";
    requestedLevel: ClassifierReasoningLevel;
    effectiveLevel: EffectiveClassifierReasoningLevel;
  };

export type ClassifierReasoningLog =
  | ClassifierReasoning
  | {
    mode: "explicit";
    requestedLevel: ClassifierReasoningLevel;
    effectiveLevel?: undefined;
  };

/** Transient-error retry policy for classifier completions. */
export type ClassifierRetryConfig = {
  /** Total completion attempts for transient failures (1 = no retry). */
  maxAttempts: number;
  /** First backoff delay in ms; doubles per additional retry. */
  baseDelayMs: number;
};

/** First-pass risk scorer (Gemini Decisions API). Its endpoint and key live in the secrets file. */
export type DecisionJudgeConfig = {
  enabled: boolean;
  model: string;
  timeoutMs: number;
};

export type DecisionProbabilities = Record<
  | "hard_deny"
  | "soft_destructive"
  | "soft_external"
  | "soft_policy"
  | "prompt_injection"
  | "explicit_user_auth"
  | "overall_block",
  number
>;

/** What the decision judge did with one action. */
export type DecisionStageResult = {
  /** escalate: the generative judge decides. unavailable: no usable score, so the generative judge runs in full. */
  outcome: "allow" | "block" | "escalate" | "unavailable";
  model: string;
  reason: string;
  durationMs: number;
  probabilities?: DecisionProbabilities;
  /** The endpoint rejected the key, model, or request; retrying cannot help. */
  misconfigured?: true;
};

/** Observability log configuration. Off by default. */
export type LogConfig = {
  enabled: boolean;
  /** When true, also log classifier prompt/response payloads. */
  classifierIo: boolean;
};

export type AutoModeSettings = {
  enabled?: boolean;
  classifierModel?: string;
  /** Tried in order when the primary classifier model is unavailable (error, timeout, malformed output, no credentials). */
  classifierFallbackModels?: string[];
  classifierReasoningLevel?: ClassifierReasoningLevel;
  /** Score actions with the Gemini Decisions API before the generative classifier. */
  decisionJudge?: Partial<DecisionJudgeConfig>;
  /** When true, Bash commands made only of known read-only commands skip the classifier. */
  readOnlyBashFastPath?: boolean;
  /** When true, read-only tools (read/grep/find/ls) are classified instead of auto-allowed. */
  classifyReadOnlyTools?: boolean;
  /** Override the fast-stage completion token budget (default 512). */
  fastClassifierMaxTokens?: number;
  /** Override the detailed-stage completion token budget (default 1200). */
  detailedClassifierMaxTokens?: number;
  /** Per-request timeout for classifier completions in milliseconds (default 20000). */
  classifierTimeoutMs?: number;
  /** Transient-error retry policy for classifier completions (default 3 attempts, 1000 ms base delay). */
  classifierRetry?: Partial<ClassifierRetryConfig>;
  /** When true, file tools whose resolved path is inside the working directory are allowed deterministically (no classifier), and outside-CWD file access is classified. */
  allowInsideWorkingDirectory?: boolean;
  /** Path glob patterns (file tools) that are always denied before the classifier. Supports `~` and `*` (matches any characters, including `/`). */
  deniedPaths?: unknown;
  /** Tool names whose results are the user's own answers (host "ask the user" tools); those results count as user transcript evidence. */
  userInputTools?: unknown;
  maxUserTranscriptTokens?: number;
  maxToolTranscriptTokens?: number;
  environment?: unknown;
  allow?: unknown;
  protectedPaths?: unknown;
  soft_deny?: unknown;
  softDeny?: unknown;
  hard_deny?: unknown;
  hardDeny?: unknown;
  log?: Partial<LogConfig>;
};

export type SettingsFile = {
  autoMode?: AutoModeSettings;
  permissions?: {
    deny?: unknown;
    ask?: unknown;
    /**
     * Deterministic allow tier: matching calls skip the classifier only. Read
     * from user-owned config sources, never shared project config.
     */
    allow?: unknown;
  };
};

export type LoadedSettingsFile = {
  path: string;
  settings?: SettingsFile;
  diagnostics: string[];
};

export type ToolPattern = {
  raw: string;
  toolName?: string;
  argumentPattern?: string;
};

export type EffectiveConfig = {
  enabled: boolean;
  classifierModel?: string;
  classifierFallbackModels: string[];
  classifierReasoningLevel?: ClassifierReasoningLevel;
  decisionJudge: DecisionJudgeConfig;
  readOnlyBashFastPath: boolean;
  classifyReadOnlyTools: boolean;
  fastClassifierMaxTokens: number;
  detailedClassifierMaxTokens: number;
  classifierTimeoutMs: number;
  classifierRetry: ClassifierRetryConfig;
  allowInsideWorkingDirectory: boolean;
  deniedPaths: string[];
  userInputTools: string[];
  maxUserTranscriptTokens: number;
  maxToolTranscriptTokens: number;
  environment: string[];
  allow: string[];
  protectedPaths: string[];
  softDeny: string[];
  hardDeny: string[];
  permissionDeny: ToolPattern[];
  permissionAsk: ToolPattern[];
  permissionAllow: ToolPattern[];
  log: LogConfig;
};

export type AutoModeState = {
  enabledOverride?: boolean;
  lastDecision?: "allow" | "block";
  lastReason?: string;
  checkedActions: number;
  blockedActions: number;
  classifierAllowed: number;
  classifierDenied: number;
  /** Classifications decided by a fallback model because an earlier model was unavailable. */
  classifierFailovers: number;
  /** Classifications where every classifier model was unavailable, so the action was blocked fail-closed. */
  classifierUnavailable: number;
  /** Decision judge outcomes; absent until it first runs in the session. */
  decisionJudge?: Record<DecisionStageResult["outcome"], number>;
  /** What decided the last action, and how long the review took. */
  lastKind?: DecisionKind;
  lastDurationMs?: number;
  recentDenials: DenialRecord[];
};

export type DenialRecord = {
  timestamp: number;
  toolName: string;
  reason: string;
  action: string;
  kind:
    | "permissions.deny"
    | "permissions.ask"
    | "deterministic-hard-deny"
    | "deterministic-path-deny"
    | "classifier"
    | "decision-judge"
    | "setup";
};

/** Denial kind plus the deterministic allow fast paths, used for decision log entries. */
export type DecisionKind =
  | DenialRecord["kind"]
  | "permissions.allow"
  | "read-only"
  | "read-only-bash"
  | "inside-working-directory";

export type ClassificationDecision = {
  decision: "allow" | "block";
  tier: "hard_deny" | "soft_deny" | "allow" | "explicit_intent" | "none";
  reason: string;
  /** The classifier could not produce a verdict (error, timeout, malformed output, no credentials); distinct from a verdict that happens to block. */
  unavailable?: true;
};

/** One classifier model that was unavailable before the decision was made. */
export type ClassifierFailover = { model: string; reason: string };

/** One classifier attempt: the raw model response (or error) and parsed decision. */
export type ClassifierIoAttempt = {
  /** Model this attempt ran against; set when more than one classifier model is configured. */
  model?: string;
  stage: "fast" | "detailed";
  attempt: number;
  response?: {
    stopReason?: string;
    text: string;
    model: string;
    timestamp: number;
    usage: AssistantMessage["usage"];
    errorMessage?: string;
  };
  parsed?: ClassificationDecision;
  error?: string;
  /** How far the failed request got on the wire, e.g. the undici cause the SDK dropped. */
  transport?: string;
  durationMs: number;
  /** Backoff delay scheduled after this failed attempt, when a retry follows. */
  retryDelayMs?: number;
};

/** Full classifier I/O for an action, surfaced for optional observability logging. */
export type ClassifierIo = {
  model: string;
  reasoning: ClassifierReasoning;
  prompt: {
    system: string;
    context: string;
    action: string;
    fastInstruction: string;
    detailedInstruction: string;
  };
  attempts: ClassifierIoAttempt[];
  durationMs: number;
};

/** Classification decision plus resolved reasoning and the I/O that produced it (when available). */
export type ClassifyResult = ClassificationDecision & {
  reasoning?: ClassifierReasoningLog;
  io?: ClassifierIo;
  /** Models skipped as unavailable, in order; empty/absent when the first model decided. */
  failover?: ClassifierFailover[];
  /** Present when the decision judge is enabled and has a key. */
  decisionStage?: DecisionStageResult;
};

export type SettingsSources = {
  globalSettings?: SettingsFile[];
  projectLocalSettings?: SettingsFile[];
  projectSharedSettings?: SettingsFile[];
  inlineSettings?: SettingsFile[];
};

export type ConfigLoadResult = {
  config: EffectiveConfig;
  diagnostics: string[];
};

export type ClassifyAction = (
  ctx: ExtensionContext,
  config: EffectiveConfig,
  action: string,
  loadedContext: string,
) => Promise<ClassifyResult>;
