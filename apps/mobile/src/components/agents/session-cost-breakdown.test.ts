/* eslint-disable max-lines -- cohesive unit suite for cost breakdown + older-activity residual */
import { describe, expect, it } from 'vitest';

import { getOlderActivityCostUsd, getSessionCostBreakdown } from './session-cost-breakdown';
import {
  type AssistantMessage,
  type Part,
  type StepFinishPart,
  type StoredMessage,
} from '@kilocode/cloud-agent-sdk';

/**
 * F2 — cost breakdown helper.
 *
 * Correctness-critical contract:
 *   Σ(per-model costUsd) + subagentCostUsd === totalCostUsd
 *
 * This must hold when there is no subagent delta and when there is one
 * (subagent cost is folded into the parent message but never written onto
 * a step-finish part, so totalCostUsd > Σ(step-finish cost) in that case).
 */
function assistantInfo(overrides: Partial<AssistantMessage> = {}): AssistantMessage {
  return {
    id: 'msg-1',
    sessionID: 'ses-1',
    role: 'assistant',
    time: { created: 1 },
    parentID: 'msg-0',
    modelID: 'claude-sonnet-4',
    providerID: 'kilo',
    mode: 'code',
    agent: 'test',
    path: { cwd: '/', root: '/' },
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    ...overrides,
  };
}

function stepFinish(overrides: Partial<StepFinishPart> = {}): StepFinishPart {
  return {
    id: 'p-finish',
    sessionID: 'ses-1',
    messageID: 'msg-1',
    type: 'step-finish',
    reason: 'stop',
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    ...overrides,
  };
}

function storedMessage(info: AssistantMessage, parts: Part[] = []): StoredMessage {
  return { info, parts };
}

function stepFinishWithModel(
  model: { providerID: string; modelID: string },
  overrides: Partial<StepFinishPart> = {}
): StepFinishPart {
  return Object.assign(stepFinish(overrides), { model }) as StepFinishPart;
}

const oneOneTokens = { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } };
const fbTokens = { input: 5, output: 6, reasoning: 1, cache: { read: 2, write: 1 } };
const cacheTokens = { input: 10, output: 0, reasoning: 0, cache: { read: 30, write: 5 } };
const outTokens = { input: 0, output: 5, reasoning: 0, cache: { read: 0, write: 0 } };

describe('getSessionCostBreakdown', () => {
  it('returns zero totals and zero subagent cost for an empty message list', () => {
    const result = getSessionCostBreakdown([], 0);
    expect(result.totals).toEqual({
      input: 0,
      output: 0,
      reasoning: 0,
      cacheRead: 0,
      cacheWrite: 0,
      total: 0,
      cacheRatePct: null,
    });
    expect(result.models).toEqual([]);
    expect(result.attributedCostUsd).toBe(0);
    expect(result.subagentCostUsd).toBe(0);
  });

  it('computes cacheRatePct and returns null when the denominator is zero', () => {
    const zeroResult = getSessionCostBreakdown(
      [storedMessage(assistantInfo({ tokens: outTokens }), [stepFinish({ tokens: outTokens })])],
      0
    );
    const cacheResult = getSessionCostBreakdown(
      [
        storedMessage(assistantInfo({ tokens: cacheTokens }), [
          stepFinish({ tokens: cacheTokens }),
        ]),
      ],
      0
    );
    expect(zeroResult.totals.cacheRatePct).toBeNull();
    expect(cacheResult.totals.cacheRatePct).toBeCloseTo(66.6666, 3);
  });

  it('groups by routed model and falls back to message.info for info-only messages', () => {
    const routedPart = stepFinishWithModel(
      { providerID: 'anthropic', modelID: 'claude-sonnet-4' },
      { cost: 0.007, tokens: { input: 1, output: 2, reasoning: 0, cache: { read: 0, write: 0 } } }
    );
    const infoOnlyMessage = storedMessage(
      assistantInfo({ id: 'msg-2', providerID: 'kilo', modelID: 'claude-sonnet-4', cost: 0.003 })
    );
    const result = getSessionCostBreakdown(
      [storedMessage(assistantInfo({ cost: 0.01 }), [routedPart]), infoOnlyMessage],
      0.01
    );
    expect(result.models).toHaveLength(2);
    const anthropic = result.models.find(m => m.providerID === 'anthropic');
    const kilo = result.models.find(m => m.providerID === 'kilo');
    expect(anthropic?.costUsd).toBeCloseTo(0.007, 6);
    expect(anthropic?.steps).toBe(1);
    expect(kilo?.costUsd).toBeCloseTo(0.003, 6);
    expect(kilo?.steps).toBe(1);
    expect(result.attributedCostUsd).toBeCloseTo(0.01, 6);
    expect(result.subagentCostUsd).toBeCloseTo(0, 6);
  });

  it('falls back to message.info as one step when a message has no step-finish parts', () => {
    const result = getSessionCostBreakdown(
      [storedMessage(assistantInfo({ cost: 0.05, tokens: fbTokens }))],
      0.05
    );
    expect(result.models).toHaveLength(1);
    const first = result.models[0];
    expect(first?.providerID).toBe('kilo');
    expect(first?.modelID).toBe('claude-sonnet-4');
    expect(first?.steps).toBe(1);
    expect(first?.costUsd).toBe(0.05);
    expect(first?.tokens).toEqual({
      input: 5,
      output: 6,
      reasoning: 1,
      cacheRead: 2,
      cacheWrite: 1,
      total: 15,
    });
    expect(result.totals.total).toBe(15);
  });

  it('skips user messages and non-assistant roles', () => {
    const userMessage: StoredMessage = {
      info: {
        id: 'u-1',
        sessionID: 'ses-1',
        role: 'user',
        time: { created: 1 },
        agent: 'test',
        model: { providerID: 'kilo', modelID: 'claude-sonnet-4' },
      },
      parts: [],
    };
    const result = getSessionCostBreakdown([userMessage], 0);
    expect(result.models).toEqual([]);
    expect(result.totals.total).toBe(0);
  });

  it('ignores non-step-finish parts on assistant messages', () => {
    const textPart: Part = {
      id: 'p-text',
      sessionID: 'ses-1',
      messageID: 'msg-1',
      type: 'text',
      text: 'hello',
    };
    const result = getSessionCostBreakdown(
      [
        storedMessage(
          assistantInfo({
            cost: 0.02,
            tokens: { input: 3, output: 4, reasoning: 0, cache: { read: 0, write: 0 } },
          }),
          [textPart]
        ),
      ],
      0.02
    );
    expect(result.models).toHaveLength(1);
    expect(result.models[0]?.steps).toBe(1);
    expect(result.models[0]?.costUsd).toBe(0.02);
  });

  it('reconciles WITHOUT a subagent delta: sum(per-model) + subagent = totalCost', () => {
    const messages: StoredMessage[] = [
      storedMessage(assistantInfo({ id: 'm1', cost: 0.01 }), [
        stepFinish({ id: 'sf-1', cost: 0.01, tokens: oneOneTokens }),
      ]),
      storedMessage(assistantInfo({ id: 'm2', cost: 0.02 }), [
        stepFinish({ id: 'sf-2', cost: 0.02, tokens: oneOneTokens }),
      ]),
    ];
    const result = getSessionCostBreakdown(messages, 0.03);
    const sum = result.models.reduce((s, m) => s + m.costUsd, 0);
    expect(sum + result.subagentCostUsd).toBeCloseTo(
      result.attributedCostUsd + result.subagentCostUsd,
      6
    );
    expect(result.attributedCostUsd + result.subagentCostUsd).toBeCloseTo(0.03, 6);
    expect(result.subagentCostUsd).toBeCloseTo(0, 6);
  });

  it('reconciles WITH a subagent delta: sum(per-model) + subagent = totalCost', () => {
    const messages: StoredMessage[] = [
      storedMessage(assistantInfo({ id: 'm1', cost: 0.07 }), [
        stepFinish({ id: 'sf-1', cost: 0.05, tokens: oneOneTokens }),
      ]),
    ];
    const result = getSessionCostBreakdown(messages, 0.07);
    expect(result.attributedCostUsd).toBeCloseTo(0.05, 6);
    expect(result.subagentCostUsd).toBeCloseTo(0.02, 6);
    expect(result.attributedCostUsd + result.subagentCostUsd).toBeCloseTo(0.07, 9);
  });

  it('clamps subagentCostUsd to 0 when attributed exceeds totalCost (defensive)', () => {
    const messages: StoredMessage[] = [
      storedMessage(assistantInfo({ id: 'm1', cost: 0.1 }), [
        stepFinish({ id: 'sf-1', cost: 0.1, tokens: oneOneTokens }),
      ]),
    ];
    const result = getSessionCostBreakdown(messages, 0.05);
    expect(result.subagentCostUsd).toBe(0);
    expect(result.attributedCostUsd + result.subagentCostUsd).toBeCloseTo(
      result.attributedCostUsd,
      6
    );
  });

  it('treats floating-point drift above totalCost as zero subagent cost', () => {
    // Three costs of 0.1 sum to 0.30000000000000004, so the authoritative total
    // is slightly less than attributed; no spurious "Subagents" row is emitted.
    const messages: StoredMessage[] = [
      storedMessage(assistantInfo({ id: 'm1', cost: 0.1 }), [
        stepFinish({ id: 'sf-1', cost: 0.1 }),
      ]),
      storedMessage(assistantInfo({ id: 'm2', cost: 0.1 }), [
        stepFinish({ id: 'sf-2', cost: 0.1 }),
      ]),
      storedMessage(assistantInfo({ id: 'm3', cost: 0.1 }), [
        stepFinish({ id: 'sf-3', cost: 0.1 }),
      ]),
    ];
    const result = getSessionCostBreakdown(messages, 0.3);
    expect(result.attributedCostUsd).toBeGreaterThan(0.3);
    expect(result.subagentCostUsd).toBe(0);
    expect(result.attributedCostUsd + result.subagentCostUsd).toBeCloseTo(0.3, 12);
  });

  it('emits no subagent residual when residual is exactly zero', () => {
    const messages: StoredMessage[] = [
      storedMessage(assistantInfo({ cost: 0.05 }), [stepFinish({ cost: 0.05 })]),
    ];
    const result = getSessionCostBreakdown(messages, 0.05);
    expect(result.attributedCostUsd).toBeCloseTo(0.05, 12);
    expect(result.subagentCostUsd).toBe(0);
    expect(result.attributedCostUsd + result.subagentCostUsd).toBeCloseTo(0.05, 12);
  });

  it('emits no subagent residual when positive residual is below epsilon (distinguishes epsilon logic from Math.max clamp)', () => {
    const messages: StoredMessage[] = [
      storedMessage(assistantInfo({ cost: 0.05 }), [stepFinish({ cost: 0.05 })]),
    ];
    const result = getSessionCostBreakdown(messages, 0.05 + 5e-7);
    expect(result.attributedCostUsd).toBeCloseTo(0.05, 12);
    expect(result.subagentCostUsd).toBe(0);
    expect(result.attributedCostUsd + result.subagentCostUsd).toBeCloseTo(0.05, 12);
  });

  it('emits no subagent residual when positive residual is just below epsilon', () => {
    const messages: StoredMessage[] = [
      storedMessage(assistantInfo({ cost: 0.05 }), [stepFinish({ cost: 0.05 })]),
    ];
    const result = getSessionCostBreakdown(messages, 0.05 + 9e-7);
    expect(result.attributedCostUsd).toBeCloseTo(0.05, 12);
    expect(result.subagentCostUsd).toBe(0);
    expect(result.attributedCostUsd + result.subagentCostUsd).toBeCloseTo(0.05, 12);
  });

  it('surfaces a genuine subagent residual greater than epsilon', () => {
    const messages: StoredMessage[] = [
      storedMessage(assistantInfo({ id: 'm1', cost: 0.05 }), [
        stepFinish({ id: 'sf-1', cost: 0.03, tokens: oneOneTokens }),
      ]),
    ];
    const result = getSessionCostBreakdown(messages, 0.05);
    expect(result.attributedCostUsd).toBeCloseTo(0.03, 6);
    expect(result.subagentCostUsd).toBeCloseTo(0.02, 6);
    expect(result.attributedCostUsd + result.subagentCostUsd).toBeCloseTo(0.05, 9);
  });

  it('does not collide model keys containing colons', () => {
    const messages = [
      storedMessage(assistantInfo({ id: 'm1', providerID: 'a:b', modelID: 'c' }), [
        stepFinish({ id: 'sf-1', tokens: oneOneTokens }),
      ]),
      storedMessage(assistantInfo({ id: 'm2', providerID: 'a', modelID: 'b:c' }), [
        stepFinish({ id: 'sf-2', tokens: oneOneTokens }),
      ]),
    ];
    const result = getSessionCostBreakdown(messages, 0);
    expect(result.models.map(m => [m.providerID, m.modelID])).toEqual([
      ['a:b', 'c'],
      ['a', 'b:c'],
    ]);
  });

  it('sanitizes negative and non-finite costs and token counts', () => {
    const messages = [
      storedMessage(
        assistantInfo({ cost: -1, tokens: { ...oneOneTokens, input: -5, output: Number.NaN } }),
        [
          stepFinish({
            id: 'sf-1',
            cost: -0.01,
            tokens: {
              input: -1,
              output: Number.NaN,
              reasoning: Number.POSITIVE_INFINITY,
              cache: { read: -2, write: Number.NEGATIVE_INFINITY },
            },
          }),
          stepFinish({ id: 'sf-2', cost: 0.02, tokens: { ...oneOneTokens, input: 3, output: 4 } }),
        ]
      ),
    ];
    const result = getSessionCostBreakdown(messages, 0.02);
    expect(result.models).toHaveLength(1);
    expect(result.models[0]?.costUsd).toBeCloseTo(0.02, 12);
    expect(result.models[0]?.tokens).toEqual({
      input: 3,
      output: 4,
      reasoning: 0,
      cacheRead: 0,
      cacheWrite: 0,
      total: 7,
    });
    expect(result.totals.total).toBe(7);
    expect(result.attributedCostUsd).toBeCloseTo(0.02, 12);
  });

  it('treats missing tokens and cache fields as zeros', () => {
    const partialStep = stepFinish({ id: 'sf-partial', cost: 0.01 });
    Reflect.deleteProperty(partialStep, 'tokens');
    const stepMessage = assistantInfo({ cost: 0.01 });
    const partialInfo = assistantInfo({
      id: 'msg-2',
      modelID: 'other-model',
      cost: 0,
      tokens: { input: 4 } as unknown as AssistantMessage['tokens'],
    });
    const result = getSessionCostBreakdown(
      [storedMessage(stepMessage, [partialStep]), storedMessage(partialInfo)],
      0.01
    );
    const zeroTokens = {
      input: 0,
      output: 0,
      reasoning: 0,
      cacheRead: 0,
      cacheWrite: 0,
      total: 0,
    };
    expect(result.models[0]?.tokens).toEqual(zeroTokens);
    expect(result.models[0]?.costUsd).toBeCloseTo(0.01, 12);
    expect(result.models[1]?.tokens).toEqual({ ...zeroTokens, input: 4, total: 4 });
  });

  it('falls back to info cost when no step-finish cost is valid', () => {
    const invalidSteps = [
      stepFinish({ id: 'sf-nan', cost: Number.NaN, tokens: oneOneTokens }),
      stepFinish({ id: 'sf-negative', cost: -0.01, tokens: oneOneTokens }),
    ];
    const result = getSessionCostBreakdown(
      [storedMessage(assistantInfo({ cost: 0.05 }), invalidSteps)],
      0.05
    );
    expect(result.models).toHaveLength(1);
    expect(result.models[0]?.steps).toBe(2);
    expect(result.models[0]?.costUsd).toBeCloseTo(0.05, 12);
    expect(result.attributedCostUsd).toBeCloseTo(0.05, 12);
    expect(result.subagentCostUsd).toBe(0);
  });

  it('keeps zero step-finish cost authoritative without using info cost', () => {
    const result = getSessionCostBreakdown(
      [storedMessage(assistantInfo({ cost: 0.07 }), [stepFinish({ cost: 0 })])],
      0.07
    );
    expect(result.models[0]?.costUsd).toBe(0);
    expect(result.subagentCostUsd).toBeCloseTo(0.07, 12);
  });

  it('keeps info cost on native v2 messages that use a subagent tool', () => {
    const messageID = 'msg_assistant';
    const taskPart: Part = {
      id: `${messageID}_000000`,
      sessionID: 'ses-1',
      messageID,
      type: 'tool',
      callID: 'call-1',
      tool: 'task',
      state: {
        status: 'completed',
        input: {},
        output: 'done',
        title: 'Subtask',
        metadata: {},
        time: { start: 1, end: 2 },
      },
    };
    const result = getSessionCostBreakdown(
      [storedMessage(assistantInfo({ id: messageID, cost: 0.25 }), [taskPart])],
      0.25
    );
    expect(result.models).toHaveLength(1);
    expect(result.models[0]?.costUsd).toBeCloseTo(0.25, 12);
    expect(result.subagentCostUsd).toBe(0);
  });

  it('excludes folded child cost from a stepless task wrapper while counting its tokens', () => {
    const taskPart: Part = {
      id: 'task-1',
      sessionID: 'ses-1',
      messageID: 'msg-1',
      type: 'tool',
      callID: 'call-1',
      tool: 'task',
      state: {
        status: 'completed',
        input: {},
        output: 'done',
        title: 'Subtask',
        metadata: {},
        time: { start: 1, end: 2 },
      },
    };
    const messages = [
      storedMessage(
        assistantInfo({ cost: 0.42, tokens: { ...oneOneTokens, input: 7, output: 3 } }),
        [taskPart]
      ),
    ];
    const result = getSessionCostBreakdown(messages, 0.42);
    expect(result.models).toHaveLength(1);
    expect(result.models[0]?.costUsd).toBe(0);
    expect(result.models[0]?.tokens.input).toBe(7);
    expect(result.models[0]?.tokens.output).toBe(3);
    expect(result.subagentCostUsd).toBeCloseTo(0.42, 12);
  });

  it('groups multiple step-finish parts of one message under their own routed models', () => {
    const info = assistantInfo({ cost: 0.06 });
    const partA = stepFinishWithModel(
      { providerID: 'anthropic', modelID: 'claude-sonnet-4' },
      { id: 'sf-a', cost: 0.02, tokens: oneOneTokens }
    );
    const partB = stepFinishWithModel(
      { providerID: 'openai', modelID: 'gpt-4o' },
      { id: 'sf-b', cost: 0.04, tokens: oneOneTokens }
    );
    const result = getSessionCostBreakdown([storedMessage(info, [partA, partB])], 0.06);
    expect(result.models).toHaveLength(2);
    const anthropic = result.models.find(m => m.providerID === 'anthropic');
    const openai = result.models.find(m => m.providerID === 'openai');
    expect(anthropic?.costUsd).toBeCloseTo(0.02, 6);
    expect(anthropic?.steps).toBe(1);
    expect(openai?.costUsd).toBeCloseTo(0.04, 6);
    expect(openai?.steps).toBe(1);
    expect(result.attributedCostUsd).toBeCloseTo(0.06, 6);
    expect(result.subagentCostUsd).toBeCloseTo(0, 6);
  });
});

describe('getOlderActivityCostUsd', () => {
  it('returns 0 when total is null or non-finite', () => {
    expect(getOlderActivityCostUsd(null, 0.01)).toBe(0);
    expect(getOlderActivityCostUsd(Number.NaN, 0.01)).toBe(0);
    expect(getOlderActivityCostUsd(Number.POSITIVE_INFINITY, 0.01)).toBe(0);
  });

  it('returns 0 when residual rounds to $0.0000 at the display boundary', () => {
    // 49 µ$ rounds to $0.0000 with toFixed(4) and should be absorbed.
    expect(getOlderActivityCostUsd(50_000 + 49, 0.05)).toBe(0);
  });

  it('returns exact residual when it renders a non-zero display amount', () => {
    // 200 µ$ renders $0.0002 — safely above the 4-decimal rounding boundary.
    // (The gate is display-aligned: whatever formatCost shows decides; a ~50 µ$
    // subtraction residual lands below 0.00005 in floating point and suppresses.)
    expect(getOlderActivityCostUsd(50_000 + 200, 0.05)).toBeCloseTo(200e-6, 9);
  });

  it('returns 0 when residual is zero or within epsilon', () => {
    expect(getOlderActivityCostUsd(50_000, 0.05)).toBe(0);
    // +0.5µ$ and +0.9µ$ are both below COST_RECONCILIATION_EPSILON_USD (1e-6)
    expect(getOlderActivityCostUsd(50_000 + 0.5, 0.05)).toBe(0);
    expect(getOlderActivityCostUsd(50_000 + 0.9, 0.05)).toBe(0);
  });

  it('returns exact residual when persisted exceeds live beyond epsilon', () => {
    // 0.07 USD persisted, 0.05 live → 0.02 residual
    expect(getOlderActivityCostUsd(70_000, 0.05)).toBeCloseTo(0.02, 9);
  });

  it('returns 0 when persisted is less than or equal to live', () => {
    expect(getOlderActivityCostUsd(30_000, 0.05)).toBe(0);
    expect(getOlderActivityCostUsd(50_000, 0.05)).toBe(0);
  });

  it('reconciles attributed + subagent + older activity to page total within epsilon', () => {
    // Live breakdown: attributed 0.03 + subagent 0.02 = 0.05 live
    // Page total: 0.08 USD (80_000 µ$) → older activity 0.03
    const messages: StoredMessage[] = [
      storedMessage(assistantInfo({ id: 'm1', cost: 0.05 }), [
        stepFinish({ id: 'sf-1', cost: 0.03, tokens: oneOneTokens }),
      ]),
    ];
    const liveCostUsd = 0.05;
    const totalCostMicrodollars = 80_000;
    const breakdown = getSessionCostBreakdown(messages, liveCostUsd);
    const olderActivityCostUsd = getOlderActivityCostUsd(totalCostMicrodollars, liveCostUsd);

    expect(breakdown.attributedCostUsd).toBeCloseTo(0.03, 6);
    expect(breakdown.subagentCostUsd).toBeCloseTo(0.02, 6);
    expect(olderActivityCostUsd).toBeCloseTo(0.03, 6);
    expect(
      breakdown.attributedCostUsd + breakdown.subagentCostUsd + olderActivityCostUsd
    ).toBeCloseTo(totalCostMicrodollars / 1e6, 9);
  });
});
