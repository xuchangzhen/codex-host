import type {
  HostItemSnapshot,
  HostTurnSnapshot,
  TurnStartCommand,
} from "@codexhost/harness-adapter";

/** Cap simulated context history window per turn so very long sessions do not explode estimates. */
const MAX_ESTIMATED_CONTEXT_TOKENS = 200_000;

/**
 * Character-based BPE approximation for Harnesses (like Doubao CLI) whose native protocol does
 * not emit token counts. CJK characters average ~0.75 tokens and Latin/code ~0.28 tokens per char
 * across modern bilingual tokenizers (DeepSeek, GLM, Qwen, Seed).
 */
export function estimateTextTokens(text: string): number {
  const trimmed = text.trim();
  if (!trimmed) return 0;
  let cjk = 0;
  let other = 0;
  for (const char of trimmed) {
    const code = char.codePointAt(0) ?? 0;
    const isCjk =
      (code >= 0x3040 && code <= 0x30ff) ||
      (code >= 0x3400 && code <= 0x9fff) ||
      (code >= 0xac00 && code <= 0xd7af) ||
      (code >= 0xf900 && code <= 0xfaff) ||
      (code >= 0x20000 && code <= 0x2fa1f);
    if (isCjk) cjk += 1;
    else other += 1;
  }
  return Math.max(1, Math.ceil(cjk * 0.75 + other * 0.28));
}

function serializeValue(value: unknown): string {
  if (typeof value === "string") return value;
  if (value === null || value === undefined) return "";
  try {
    return JSON.stringify(value);
  } catch {
    return "";
  }
}

export function extractInputText(input: TurnStartCommand["input"]): string {
  return input
    .map((part) => (part.type === "text" ? part.text : ""))
    .filter((text) => text.length > 0)
    .join("\n");
}

function itemTokens(snapshot: HostItemSnapshot): {
  outputTokens: number;
  reasoningTokens: number;
  toolResultInputTokens: number;
} {
  const { item } = snapshot;
  switch (item.type) {
    case "agentMessage":
      return {
        outputTokens: estimateTextTokens(item.text),
        reasoningTokens: 0,
        toolResultInputTokens: 0,
      };
    case "reasoning": {
      const tokens = estimateTextTokens(item.text);
      return { outputTokens: tokens, reasoningTokens: tokens, toolResultInputTokens: 0 };
    }
    case "commandExecution":
      return {
        outputTokens: estimateTextTokens(item.command),
        reasoningTokens: 0,
        toolResultInputTokens: estimateTextTokens(item.output ?? ""),
      };
    case "toolExecution":
      return {
        outputTokens: estimateTextTokens(`${item.toolName} ${serializeValue(item.arguments)}`),
        reasoningTokens: 0,
        toolResultInputTokens: estimateTextTokens(serializeValue(item.output)),
      };
    case "fileChange":
      return {
        outputTokens: item.changes.reduce(
          (sum, change) => sum + estimateTextTokens(change.unifiedDiff ?? change.path),
          0,
        ),
        reasoningTokens: 0,
        toolResultInputTokens: 0,
      };
    default:
      return { outputTokens: 0, reasoningTokens: 0, toolResultInputTokens: 0 };
  }
}

function turnVisibleTokens(turn: HostTurnSnapshot): number {
  let total = estimateTextTokens(extractInputText(turn.input));
  for (const snapshot of turn.items) {
    const counts = itemTokens(snapshot);
    total += counts.outputTokens + counts.toolResultInputTokens;
  }
  return total;
}

export interface EstimatedTurnTokens {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly reasoningOutputTokens?: number;
}

/**
 * Estimates visible input and output tokens for one Doubao Turn. Prior turns contribute to the
 * conversation context (capped at `MAX_ESTIMATED_CONTEXT_TOKENS`), tool outputs count toward input,
 * and assistant text, reasoning, and tool invocations count toward output.
 */
export function estimateDoubaoTurnTokens(
  input: TurnStartCommand["input"],
  items: readonly HostItemSnapshot[],
  priorHistory: readonly HostTurnSnapshot[],
): EstimatedTurnTokens | null {
  let priorContext = 0;
  for (const turn of priorHistory) {
    priorContext = Math.min(MAX_ESTIMATED_CONTEXT_TOKENS, priorContext + turnVisibleTokens(turn));
  }
  const promptTokens = estimateTextTokens(extractInputText(input));
  let outputTokens = 0;
  let reasoningTokens = 0;
  let toolInputTokens = 0;
  for (const snapshot of items) {
    const counts = itemTokens(snapshot);
    outputTokens += counts.outputTokens;
    reasoningTokens += counts.reasoningTokens;
    toolInputTokens += counts.toolResultInputTokens;
  }
  const inputTokens = priorContext + promptTokens + toolInputTokens;
  if (inputTokens === 0 && outputTokens === 0) return null;
  return {
    inputTokens,
    outputTokens,
    ...(reasoningTokens > 0 && reasoningTokens <= outputTokens
      ? { reasoningOutputTokens: reasoningTokens }
      : {}),
  };
}

const OPAQUE_ID_MODELS: Readonly<Record<string, string>> = {
  "4": "doubao-seed-2.1-turbo",
  "9": "doubao-auto",
  "seed-2-2-preview": "doubao-seed-2.2-turbo",
  "seed-lite-7b": "doubao-seed-2.1-lite",
};

const DISPLAY_NAME_PATTERNS: ReadonlyArray<readonly [RegExp, string]> = [
  [/^(?:豆包|doubao)\s*2\.2\s*turbo$/iu, "doubao-seed-2.2-turbo"],
  [/^(?:豆包|doubao)\s*2\.1\s*turbo$/iu, "doubao-seed-2.1-turbo"],
  [/^(?:豆包|doubao)\s*2\.1\s*pro$/iu, "doubao-seed-2.1-pro"],
  [/^(?:豆包|doubao)\s*2\.1\s*lite$/iu, "doubao-seed-2.1-lite"],
  [/^(?:豆包|doubao)\s*2\.0\s*code$/iu, "doubao-seed-2.0-code"],
  [/^(?:豆包|doubao)\s*2\.0\s*pro$/iu, "doubao-seed-2.0-pro"],
  [/^(?:豆包|doubao)\s*2\.0\s*lite$/iu, "doubao-seed-2.0-lite"],
  [/^(?:豆包|doubao)\s*2\.0\s*mini$/iu, "doubao-seed-2.0-mini"],
];

/**
 * Maps Doubao CLI's opaque internal model IDs (`4`, `seed-2-2-preview`, `seed-lite-7b`) to
 * canonical Doubao Seed model names so the price catalog recognizes them automatically.
 * Named models (`person-deepseek-v4-1-flash-261017`, `person-glm-5-3-261111`, etc.) keep their
 * native ID and are normalized by the Host's price lookup.
 */
export function normalizeDoubaoUsageModel(
  rawModelId?: string,
  displayName?: string,
): string | undefined {
  const id = rawModelId?.trim();
  const label = displayName?.trim();
  if (id && Object.hasOwn(OPAQUE_ID_MODELS, id)) {
    return OPAQUE_ID_MODELS[id];
  }
  if (label) {
    for (const [pattern, mapped] of DISPLAY_NAME_PATTERNS) {
      if (pattern.test(label)) return mapped;
    }
    if (/^auto$/iu.test(label) && (!id || /^\d+$/u.test(id))) {
      return "doubao-auto";
    }
  }
  return id || undefined;
}
