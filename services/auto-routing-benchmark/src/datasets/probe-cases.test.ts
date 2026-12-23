import { describe, expect, it, vi } from 'vitest';
import { getProbeCases, PROBE_CASE_IDS, probeCaseId, probeTranscriptFor } from './probe-cases';
import { getProbeTranscripts } from './probe-transcripts';

const PROBE_CASES = getProbeCases();
const PROBE_TRANSCRIPTS = getProbeTranscripts();

describe('metadata-only probe accessors', () => {
  it('resolves ids and route keys without building any transcript', async () => {
    vi.resetModules();
    const transcripts = await import('./probe-transcripts');
    const probeCases = await import('./probe-cases');
    const eligibility = await import('../probe/eligibility');
    const activation = await import('../probe-activation');
    const revisions = await import('../measurement-revision');
    expect(probeCases.PROBE_CASE_IDS).toHaveLength(21);
    expect(eligibility.PROBE_ROUTE_KEYS).toHaveLength(3);
    expect(activation.PROBE_ACTIVATION_CASE_IDS).toHaveLength(22);
    expect(activation.PROBE_ACTIVATION_CASE_IDS).toEqual(revisions.PROBE_REMEASURE_CASE_IDS);
    const minimums = revisions.minimumCaseRevisions('efficient', revisions.MEASUREMENT_REVISION);
    for (const caseId of probeCases.PROBE_CASE_IDS) {
      expect(minimums[caseId]).toBe(revisions.PROBE_REVISION);
    }
    for (const caseId of revisions.PROBE_REMEASURE_CASE_IDS) {
      expect(minimums[caseId]).toBe(revisions.PROBE_REVISION);
    }
    const efficientIds = revisions.deciderCaseIdsForRouter(
      'efficient',
      revisions.MEASUREMENT_REVISION
    );
    const frontierIds = revisions.deciderCaseIdsForRouter(
      'frontier',
      revisions.MEASUREMENT_REVISION
    );
    const efficientCount = revisions.deciderCaseCountForRouter(
      'efficient',
      revisions.MEASUREMENT_REVISION
    );
    const frontierCount = revisions.deciderCaseCountForRouter(
      'frontier',
      revisions.MEASUREMENT_REVISION
    );
    const probeIds = probeCases.PROBE_CASE_IDS;
    expect(efficientIds.slice(-probeIds.length)).toEqual(probeIds);
    expect(efficientCount).toBe(efficientIds.length);
    expect(frontierCount).toBe(frontierIds.length);
    expect(transcripts.getProbeTranscriptBuildCount()).toBe(0);
  }, 30_000);
});

describe('PROBE_CASES', () => {
  it('cuts every transcript at the end of each step it ran, 21 cases in all', () => {
    expect(PROBE_CASES).toHaveLength(21);
    const expected = PROBE_TRANSCRIPTS.flatMap(transcript =>
      transcript.session.steps.map((_, index) => probeCaseId(transcript.id, index + 1))
    );
    expect(PROBE_CASES.map(entry => entry.id)).toEqual(expected);
    expect(PROBE_CASE_IDS).toEqual(expected);
  });

  it('keeps ids unique and disjoint from the measured decider cases', () => {
    const ids = PROBE_CASES.map(entry => entry.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const id of ids)
      expect(id).toMatch(/^probe-cont-agent-(tool|term|multi)-[a-z0-9-]+-step-[1-3]$/);
  });

  it('ends each cut on a tool result with the transcript route and full history before it', () => {
    for (const probeCase of PROBE_CASES) {
      const { transcript, cutAfterStep } = probeCase.probe;
      expect(probeCase.taskType).toBe(transcript.taskType);
      expect(probeCase.subtaskType).toBe(transcript.subtaskType);
      expect(probeCase.check).toBe(transcript.check);
      expect(cutAfterStep).toBeGreaterThanOrEqual(1);
      expect(cutAfterStep).toBeLessThanOrEqual(transcript.session.steps.length);
      const steps = transcript.session.steps.slice(0, cutAfterStep);
      expect(steps.at(-1)?.calls.length).toBeGreaterThan(0);
    }
  });

  it('rejects a cut past the last step or on an unknown transcript', () => {
    const transcript = PROBE_TRANSCRIPTS[0]!;
    expect(probeTranscriptFor({ transcriptId: transcript.id, cutAfterStep: 1 })).toBe(transcript);
    expect(() =>
      probeTranscriptFor({
        transcriptId: transcript.id,
        cutAfterStep: transcript.session.steps.length + 1,
      })
    ).toThrow(/no cut after/);
    expect(() =>
      probeTranscriptFor({ transcriptId: 'cont-agent-missing', cutAfterStep: 1 })
    ).toThrow(/unknown transcript/);
  });
});
