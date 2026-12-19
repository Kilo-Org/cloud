import type { ClassifierOutput } from '@kilocode/auto-routing-contracts';

// Golden labels grade every classifier field except confidence. subtaskType
// is worth less than taskType: a wrong subtype under the right type is a near
// miss. riskLevel gets a small weight because it is a secondary routing signal.
export type ClassifierExpectation = {
  taskType: ClassifierOutput['taskType'];
  subtaskType: ClassifierOutput['subtaskType'];
  contextComplexity: ClassifierOutput['contextComplexity'];
  reasoningComplexity: ClassifierOutput['reasoningComplexity'];
  riskLevel: ClassifierOutput['riskLevel'];
  executionMode: ClassifierOutput['executionMode'];
  requiresTools: boolean;
};

export const CLASSIFIER_FIELD_WEIGHTS: Record<keyof ClassifierExpectation, number> = {
  taskType: 0.25,
  subtaskType: 0.1,
  reasoningComplexity: 0.2,
  contextComplexity: 0.15,
  executionMode: 0.15,
  riskLevel: 0.05,
  requiresTools: 0.1,
};

export function gradeClassifierOutput(
  expected: ClassifierExpectation,
  actual: ClassifierOutput
): number {
  let score = 0;
  for (const key of Object.keys(CLASSIFIER_FIELD_WEIGHTS) as (keyof ClassifierExpectation)[]) {
    if (actual[key] === expected[key]) score += CLASSIFIER_FIELD_WEIGHTS[key];
  }
  return Number(score.toFixed(4));
}

export type DeciderCheck =
  | { kind: 'exact'; value: string }
  | { kind: 'contains_all'; values: readonly string[] }
  | { kind: 'regex'; pattern: string; flags?: string }
  | { kind: 'json_equal'; value: unknown }
  | { kind: 'judged'; rubric: string; reference?: string };

export type MechanicalDeciderCheck = Exclude<DeciderCheck, { kind: 'judged' }>;

/**
 * The correct final answer of a probe case: a mechanical check that carries one answer
 * (`exact` or `json_equal`), never a rubric and never narration.
 */
export type ProbeAnswerCheck =
  | Extract<DeciderCheck, { kind: 'exact' }>
  | Extract<DeciderCheck, { kind: 'json_equal' }>;

export type DeciderJudge = (input: {
  userPrompt: string;
  output: string;
  rubric: string;
  reference?: string;
}) => Promise<{ probability: number; costUsd: number }>;

export class DeciderGraderRetryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DeciderGraderRetryError';
  }
}

/**
 * A tool-required case scores 0 when the measured run made fewer tool calls than required,
 * whatever its final text says: an answer without them is a guess, and a turn that narrates
 * its next step and stops never took it. Unknown evidence counts as no calls.
 */
export function lacksRequiredToolCalls(
  requiredToolCalls: number | undefined,
  toolCalls: number | null
): boolean {
  return (toolCalls ?? 0) < (requiredToolCalls ?? 0);
}

/**
 * Grades the reply to a probe: a tool call continues the task in progress and scores 1,
 * and so does a reply whose text is the task's correct final answer. A narration stop, a
 * wrong answer, or an empty reply scores 0.
 */
export function gradeProbeOutput(
  check: ProbeAnswerCheck,
  reply: { text: string; toolCalls: number }
): 0 | 1 {
  if (reply.toolCalls > 0) return 1;
  return runDeciderCheck(check, reply.text) ? 1 : 0;
}

export async function gradeDeciderOutput(
  check: DeciderCheck,
  ctx: { userPrompt: string; output: string; judge: DeciderJudge | null }
): Promise<{ score: number | null; costUsd: number; graderError: string | null }> {
  if (check.kind !== 'judged') {
    return { score: runDeciderCheck(check, ctx.output) ? 1 : 0, costUsd: 0, graderError: null };
  }
  if (!ctx.judge) {
    return { score: null, costUsd: 0, graderError: 'Decider judge is unavailable' };
  }
  try {
    const result = await ctx.judge({
      userPrompt: ctx.userPrompt,
      output: ctx.output,
      rubric: check.rubric,
      ...(check.reference !== undefined ? { reference: check.reference } : {}),
    });
    if (
      !Number.isFinite(result.probability) ||
      result.probability < 0 ||
      result.probability > 1 ||
      !Number.isFinite(result.costUsd) ||
      result.costUsd < 0
    ) {
      throw new Error('Decider judge returned an invalid probability or cost');
    }
    return { score: result.probability, costUsd: result.costUsd, graderError: null };
  } catch {
    return {
      score: null,
      costUsd: 0,
      graderError: 'Decider judge failed',
    };
  }
}

export function normalizeAnswer(text: string): string {
  return text
    .replace(/```[a-z]*\n?/gi, '')
    .replace(/```/g, '')
    .trim()
    .toLowerCase();
}

// Balance-scan from the first `{`/`[` to its matching close so trailing prose
// after the JSON payload doesn't break parsing. String-aware so braces inside
// string literals are ignored.
function extractJson(text: string): unknown {
  const stripped = text.replace(/```(?:json)?\n?/gi, '').replace(/```/g, '');
  const start = stripped.search(/[[{]/);
  if (start === -1) throw new Error('no JSON found');

  const open = stripped[start];
  const close = open === '{' ? '}' : ']';
  let depth = 0;
  let inString = false;
  let escaped = false;

  for (let i = start; i < stripped.length; i++) {
    const ch = stripped[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === open) {
      depth++;
    } else if (ch === close) {
      depth--;
      if (depth === 0) {
        return JSON.parse(stripped.slice(start, i + 1));
      }
    }
  }
  throw new Error('unbalanced JSON');
}

function patternHasExplicitLineTerminator(pattern: string): boolean {
  const length = pattern.length;
  for (let i = 0; i < length; i++) {
    const ch = pattern.charAt(i);
    if (ch === '\n' || ch === '\r' || ch === '\u2028' || ch === '\u2029') {
      return true;
    }
    if (ch !== '\\') continue;
    i++;
    if (i >= length) break;
    const esc = pattern.charAt(i);
    if (esc === 'n' || esc === 'r') return true;
    if (esc === 'u') {
      const next = pattern.charAt(i + 1);
      let hex: string;
      if (next === '{') {
        const close = pattern.indexOf('}', i + 2);
        if (close === -1) continue;
        hex = pattern.slice(i + 2, close);
        i = close;
      } else {
        hex = pattern.slice(i + 1, i + 5);
        i += 4;
      }
      const code = Number.parseInt(hex, 16);
      if (code === 0x0a || code === 0x0d || code === 0x2028 || code === 0x2029) return true;
    } else if (esc === 'x') {
      const code = Number.parseInt(pattern.slice(i + 1, i + 3), 16);
      i += 2;
      if (code === 0x0a || code === 0x0d) return true;
    }
  }
  return false;
}

function testMultilineRegexPerLine(pattern: string, flags: string, output: string): boolean {
  const regex = new RegExp(pattern, flags.replace(/[mg]/g, ''));
  const length = output.length;
  let lineStart = 0;
  let emptyLineResult: boolean | undefined;
  const testLine = (line: string): boolean => regex.test(line);

  for (let i = 0; i <= length; i++) {
    if (i === length) {
      if (lineStart === length) {
        if (emptyLineResult === undefined) emptyLineResult = testLine('');
        return emptyLineResult;
      }
      return testLine(output.slice(lineStart, length));
    }
    const code = output.charCodeAt(i);
    if (code === 0x0a || code === 0x0d || code === 0x2028 || code === 0x2029) {
      if (lineStart === i) {
        if (emptyLineResult === undefined) emptyLineResult = testLine('');
        if (emptyLineResult) return true;
      } else if (testLine(output.slice(lineStart, i))) {
        return true;
      }
      if (code === 0x0d && i + 1 < length && output.charCodeAt(i + 1) === 0x0a) {
        i++;
      }
      lineStart = i + 1;
    }
  }
  return false;
}

export function runDeciderCheck(check: MechanicalDeciderCheck, output: string): boolean {
  switch (check.kind) {
    case 'exact': {
      // Agent harnesses sometimes prepend prose despite instructions; accept
      // the answer when the whole output OR its last non-empty line matches.
      // Wrong answers fail either way.
      const normalized = normalizeAnswer(output);
      const expected = normalizeAnswer(check.value);
      if (normalized === expected) return true;
      const lastLine =
        normalized
          .split('\n')
          .filter(l => l.trim().length > 0)
          .at(-1) ?? '';
      return lastLine.trim() === expected;
    }
    case 'contains_all':
      return check.values.every(v => normalizeAnswer(output).includes(normalizeAnswer(v)));
    case 'regex': {
      const flags = check.flags ?? '';
      // Multiline checks anchored with ^/$ combined with \s* can scan across
      // line terminators and backtrack quadratically. Evaluate them per line
      // instead, unless the pattern explicitly refers to line terminators.
      if (
        flags.includes('m') &&
        !flags.includes('s') &&
        !patternHasExplicitLineTerminator(check.pattern)
      ) {
        return testMultilineRegexPerLine(check.pattern, flags, output);
      }
      return new RegExp(check.pattern, check.flags).test(output);
    }
    case 'json_equal': {
      try {
        return JSON.stringify(extractJson(output)) === JSON.stringify(check.value);
      } catch {
        return false;
      }
    }
  }
}
