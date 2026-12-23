import { describe, expect, it } from '@jest/globals';
import {
  COUNCIL_BLOCKING_SEVERITY,
  COUNCIL_FINDING_SEVERITIES,
  type CouncilSpecialist,
} from '@kilocode/db/schema-types';
import { COUNCIL_RESULT_MARKER_TAG } from '@kilocode/worker-utils/code-review-council';
import {
  buildCouncilOrchestratorPrompt,
  buildCouncilRuntimeAgents,
  buildSpecialistAgentPrompt,
} from './council-prompt';

const specialist = (
  overrides: Partial<CouncilSpecialist> & Pick<CouncilSpecialist, 'id'>
): CouncilSpecialist => ({
  role: 'security',
  name: 'Security',
  enabled: true,
  required: false,
  lens: 'security concerns',
  ...overrides,
});

describe('buildCouncilRuntimeAgents', () => {
  it('resolves each specialist to its own model/effort, falling back to the review default', () => {
    const agents = buildCouncilRuntimeAgents({
      specialists: [
        specialist({
          id: 'security',
          name: 'Security',
          model_slug: 'anthropic/x',
          thinking_effort: 'high',
        }),
        specialist({ id: 'performance', name: 'Performance', role: 'performance' }),
      ],
      defaultModel: 'default/model',
      defaultVariant: 'low',
    });

    expect(agents[0]).toMatchObject({
      slug: 'security',
      name: 'Security',
      config: { mode: 'subagent', model: 'anthropic/x', variant: 'high' },
    });
    // Falls back to the review default model + variant.
    expect(agents[1]).toMatchObject({
      slug: 'performance',
      config: { mode: 'subagent', model: 'default/model', variant: 'low' },
    });
    // Each sub-agent carries a prompt + description.
    expect(agents[0].config.prompt).toContain('Security');
    expect(agents[0].config.description).toBe('security concerns');
  });

  it('omits variant when neither the specialist nor the default has one (model still required)', () => {
    const [agent] = buildCouncilRuntimeAgents({
      specialists: [specialist({ id: 'security' })],
      defaultModel: 'default/model',
    });
    expect(agent.config.model).toBe('default/model');
    expect(agent.config.variant).toBeUndefined();
  });

  it('does NOT inherit the default variant for a specialist on its own model', () => {
    const [agent] = buildCouncilRuntimeAgents({
      // Own model, no effort override → must not borrow the base model's variant.
      specialists: [specialist({ id: 'security', model_slug: 'anthropic/x' })],
      defaultModel: 'default/model',
      defaultVariant: 'high',
    });
    expect(agent.config.model).toBe('anthropic/x');
    expect(agent.config.variant).toBeUndefined();
  });

  it('inherits the default variant only when the specialist also inherits the default model', () => {
    const [agent] = buildCouncilRuntimeAgents({
      specialists: [specialist({ id: 'security' })],
      defaultModel: 'default/model',
      defaultVariant: 'high',
    });
    expect(agent.config.model).toBe('default/model');
    expect(agent.config.variant).toBe('high');
  });
});

describe('buildCouncilOrchestratorPrompt', () => {
  it('includes the manifest marker contract, the specialist roster, and the base prompt', () => {
    const prompt = buildCouncilOrchestratorPrompt({
      basePrompt: 'BASE REVIEW CONTEXT',
      specialists: [
        specialist({ id: 'security', name: 'Security' }),
        specialist({ id: 'performance', name: 'Performance', role: 'performance' }),
      ],
      aggregationStrategy: 'majority',
    });

    const severityList = COUNCIL_FINDING_SEVERITIES.join('|');
    expect(prompt).toContain(COUNCIL_RESULT_MARKER_TAG);
    expect(prompt).toContain(`"severity":"${severityList}"`);
    expect(prompt).toContain(`each severity MUST be one of ${severityList}`);
    expect(prompt).toContain('subagent_type "security"');
    expect(prompt).toContain('subagent_type "performance"');
    expect(prompt).toContain('BASE REVIEW CONTEXT');
    // Coordinator must not author a vote, decision, or verdict anywhere — code owns them
    // (v2: votes derived from severities, decision from votes with coverage checks).
    expect(prompt).toContain('any vote, decision, or verdict');
  });

  it('tells the coordinator NOT to author the council table/verdict (code owns that section)', () => {
    const prompt = buildCouncilOrchestratorPrompt({
      basePrompt: 'BASE',
      specialists: [
        specialist({ id: 'security', name: 'Security' }),
        specialist({ id: 'performance', name: 'Performance', role: 'performance' }),
      ],
      aggregationStrategy: 'majority',
    });

    // Owns publishing (specialists are read-only), following the base publication instructions.
    expect(prompt).toContain('YOU publish the review');
    expect(prompt.toLowerCase()).toContain('publication instructions');
    // v2: our code injects the authoritative "## Council Review" section — the model must NOT
    // write its own table or verdict (it could contradict the computed result).
    expect(prompt).toContain('Do NOT write a "Council Review" section');
    expect(prompt).toContain('our system injects the authoritative "## Council Review" section');
    // Must neutralize the base "Recommendation" so the model publishes no merge verdict.
    expect(prompt).toContain('must NOT assert a merge verdict');
    expect(prompt).toContain('see the Council Review decision above');
  });

  it('instructs the coordinator to GROUP same-line findings (no dedup, keep max severity, drop nothing)', () => {
    const prompt = buildCouncilOrchestratorPrompt({
      basePrompt: 'BASE',
      specialists: [
        specialist({ id: 'security', name: 'Security' }),
        specialist({ id: 'correctness', name: 'Correctness', role: 'correctness' }),
      ],
      aggregationStrategy: 'unanimous',
    });

    // Distinct findings that share a line must NOT be deduped away; group and keep every lens.
    expect(prompt).toContain('GROUP findings by file:line');
    expect(prompt).toContain('do NOT dedup, merge away, or drop any finding');
    expect(prompt).toContain('lists');
    expect(prompt).toContain('HIGHEST severity among the grouped findings');
    expect(prompt).toContain('EVERY specialist finding must');
    // The old lossy instruction must be gone.
    expect(prompt).not.toContain('Merge duplicate findings');
  });

  it('instructs the coordinator to narrate progress (startup, per-specialist, done)', () => {
    const prompt = buildCouncilOrchestratorPrompt({
      basePrompt: 'BASE',
      specialists: [
        specialist({ id: 'security', name: 'Security' }),
        specialist({ id: 'performance', name: 'Performance', role: 'performance' }),
      ],
      aggregationStrategy: 'majority',
    });

    // 1. Startup line names the specialists AND the formatted governance label.
    expect(prompt).toContain(
      'Starting council review with 2 specialists (Security, Performance) using Majority governance.'
    );
    // 2. Per-specialist start. 3. All-done. 4. Done message.
    expect(prompt).toContain('Starting <name> review...');
    expect(prompt).toContain('All specialists complete');
    expect(prompt).toContain('Council review complete.');
  });
});

describe('buildSpecialistAgentPrompt', () => {
  it('scopes the specialist to its lens and asks for findings + fixed severity, NO vote (v2)', () => {
    const prompt = buildSpecialistAgentPrompt(specialist({ id: 'security', name: 'Security' }));
    expect(prompt).toContain('security concerns');
    expect(prompt).toContain('"findings"');
    expect(prompt).toContain(`"severity":"${COUNCIL_FINDING_SEVERITIES.join('|')}"`);
    // The specialist must NOT vote — the vote is code-derived from severities.
    expect(prompt).toContain('Do NOT cast a vote');
    expect(prompt).not.toContain('"vote"');
  });

  it('derives the severity scale and merge-blocking rule from canonical constants', () => {
    const prompt = buildSpecialistAgentPrompt(specialist({ id: 'security', name: 'Security' }));
    const guidanceLines = COUNCIL_FINDING_SEVERITIES.map(severity =>
      prompt.split('\n').find(line => line.startsWith(`- ${severity} — `))
    );

    expect(guidanceLines.every(Boolean)).toBe(true);
    const blockingLines = guidanceLines.filter(line => line?.includes('blocks a merge'));
    expect(blockingLines).toHaveLength(1);
    expect(blockingLines[0]).toContain(`- ${COUNCIL_BLOCKING_SEVERITY} — `);

    for (const [index, severity] of COUNCIL_FINDING_SEVERITIES.entries()) {
      const line = guidanceLines[index] ?? '';
      if (severity === COUNCIL_BLOCKING_SEVERITY) {
        expect(line).toContain('This is the ONLY severity that blocks a merge');
      } else {
        expect(line).toContain('non-blocking');
        expect(line).not.toContain('blocks a merge');
      }
    }
  });

  it('bounds the specialist: read-only, diff-scoped, and convergent (no runaway loop)', () => {
    const prompt = buildSpecialistAgentPrompt(specialist({ id: 'testing', name: 'Test coverage' }));
    expect(prompt).toContain('READ-ONLY');
    expect(prompt).toContain('Do NOT run, execute, build, or test anything');
    expect(prompt).toContain('ONLY the changed files');
    expect(prompt).toContain('report and STOP');
  });
});
