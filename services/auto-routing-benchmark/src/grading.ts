import type { ClassifierOutput } from '@kilocode/auto-routing-contracts';
import * as z from 'zod';
import { parseRegexPattern } from './multiline-regex';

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

export const MechanicalDeciderCheckSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('exact'), value: z.string() }),
  z.object({ kind: z.literal('contains_all'), values: z.array(z.string()) }),
  z.object({ kind: z.literal('regex'), pattern: z.string(), flags: z.string().optional() }),
  z.object({ kind: z.literal('json_equal'), value: z.unknown() }),
]);

export function mechanicalCheckRubric(check: MechanicalDeciderCheck): string {
  switch (check.kind) {
    case 'exact':
      return `The final answer equals ${JSON.stringify(check.value)} after removing markdown fences, trimming whitespace and ignoring case. Accept a matching last non-empty line even if preceded by prose.`;
    case 'json_equal':
      return `The final answer equals ${JSON.stringify(check.value)} as JSON, preserving array and object key order. Ignore surrounding prose and markdown fences.`;
    case 'contains_all':
      return `The final answer contains every string in ${JSON.stringify(check.values)}, ignoring case and markdown fences.`;
    case 'regex':
      return `The final answer matches the JavaScript regular expression ${JSON.stringify(check.pattern)} with flags ${JSON.stringify(check.flags ?? '')}.`;
  }
}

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

function isLineTerminatorCode(code: number): boolean {
  return code === 0x0a || code === 0x0d || code === 0x2028 || code === 0x2029;
}

function testMultilineRegexPerLine(pattern: string, flags: string, output: string): boolean {
  const regex = new RegExp(pattern, flags.replace(/[mg]/g, ''));
  const length = output.length;
  let lineStart = 0;
  let emptyLineResult: boolean | undefined;
  const testSegment = (start: number, end: number): boolean => {
    if (start === end) {
      if (emptyLineResult === undefined) emptyLineResult = regex.test('');
      return emptyLineResult;
    }
    return regex.test(output.slice(start, end));
  };

  for (let i = 0; i < length; i++) {
    if (!isLineTerminatorCode(output.charCodeAt(i))) continue;
    if (testSegment(lineStart, i)) return true;
    lineStart = i + 1;
  }
  return testSegment(lineStart, length);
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
      const native = new RegExp(check.pattern, check.flags);
      // Multiline checks anchored with ^/$ combined with \s* can scan across
      // line terminators and backtrack quadratically. Patterns that cannot
      // consume a line terminator are evaluated per line; the rest use the
      // bounded-state matcher so matches across line terminators keep the
      // same semantics.
      if (flags.includes('m')) {
        const parsed = parseRegexPattern(check.pattern, flags);
        if (parsed) {
          if (!flags.includes('y') && !parsed.mayConsumeLineTerminator) {
            return testMultilineRegexPerLine(check.pattern, flags, output);
          }
          const result = parsed.test(output);
          if (result !== null) return result;
        }
      }
      return native.test(output);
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
