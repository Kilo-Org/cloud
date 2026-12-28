import { getCodeReviewDisplayBehavior } from '@kilocode/app-shared/code-review';
import {
  getCodeReviewDetailPollInterval,
  getCodeReviewTranscriptPollInterval,
} from './code-review-stream-behavior';

describe('getCodeReviewDisplayBehavior', () => {
  it('loads persisted history without polling for a nonterminal V1 review', () => {
    expect(
      getCodeReviewDisplayBehavior({
        agentVersion: 'v1',
        status: 'running',
      })
    ).toEqual({
      isHistorical: true,
      isTerminal: false,
      shouldLoadMessages: true,
      shouldPollMessages: false,
      shouldPollStatus: false,
    });
  });

  it('keeps a personal V2 review on the live stream path while polling its status', () => {
    expect(
      getCodeReviewDisplayBehavior({
        agentVersion: 'v2',
        status: 'running',
      })
    ).toEqual({
      isHistorical: false,
      isTerminal: false,
      shouldLoadMessages: false,
      shouldPollMessages: false,
      shouldPollStatus: true,
    });
  });

  it.each(['pending', 'queued', 'running'])(
    'polls organization review transcripts when %s',
    status => {
      expect(
        getCodeReviewDisplayBehavior({
          agentVersion: 'v2',
          status,
          organizationId: 'org-1',
        })
      ).toEqual({
        isHistorical: false,
        isTerminal: false,
        shouldLoadMessages: true,
        shouldPollMessages: true,
        shouldPollStatus: false,
      });
    }
  );

  it.each(['completed', 'failed', 'cancelled', 'interrupted'])(
    'loads the transcript without polling when %s',
    status => {
      expect(
        getCodeReviewDisplayBehavior({
          agentVersion: 'v2',
          status,
          organizationId: 'org-1',
        })
      ).toEqual({
        isHistorical: false,
        isTerminal: true,
        shouldLoadMessages: true,
        shouldPollMessages: false,
        shouldPollStatus: false,
      });
    }
  );
});

describe('getCodeReviewTranscriptPollInterval', () => {
  it('backs off exponentially from 2000 ms and caps at 16000 ms', () => {
    expect(getCodeReviewTranscriptPollInterval(0)).toBe(2000);
    expect(getCodeReviewTranscriptPollInterval(1)).toBe(4000);
    expect(getCodeReviewTranscriptPollInterval(2)).toBe(8000);
    expect(getCodeReviewTranscriptPollInterval(3)).toBe(16_000);
    expect(getCodeReviewTranscriptPollInterval(4)).toBe(16_000);
    expect(getCodeReviewTranscriptPollInterval(-1)).toBe(2000);
  });
});

describe('getCodeReviewDetailPollInterval', () => {
  it.each(['completed', 'failed', 'cancelled', 'interrupted'])(
    'stops detail polling for terminal status %s',
    status => {
      expect(getCodeReviewDetailPollInterval(status, 'v2')).toBe(false);
    }
  );

  it('polls pending reviews every 5s', () => {
    expect(getCodeReviewDetailPollInterval('pending', 'v2')).toBe(5000);
  });

  it('polls legacy in-flight reviews every 5s', () => {
    expect(getCodeReviewDetailPollInterval('running', 'v1')).toBe(5000);
    expect(getCodeReviewDetailPollInterval('queued', null)).toBe(5000);
  });

  it('keeps a slow fallback for in-flight v2 reviews', () => {
    expect(getCodeReviewDetailPollInterval('queued', 'v2')).toBe(30_000);
    expect(getCodeReviewDetailPollInterval('running', 'v2')).toBe(30_000);
  });
});
