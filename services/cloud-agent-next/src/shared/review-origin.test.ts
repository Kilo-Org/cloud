import { describe, expect, it } from 'vitest';
import { kiloServerEnvForOrigin } from './kilo-server-env.js';
import {
  CODE_REVIEW_ORIGIN,
  CODE_REVIEW_REPLAY_ORIGIN,
  isCodeReviewReplayOrigin,
  isUnattendedReadOnlyReviewOrigin,
} from './review-origin.js';

describe('isUnattendedReadOnlyReviewOrigin', () => {
  it.each([CODE_REVIEW_ORIGIN, CODE_REVIEW_REPLAY_ORIGIN])('admits the %s origin', origin => {
    expect(isUnattendedReadOnlyReviewOrigin(origin)).toBe(true);
  });

  it.each([
    'cloud-agent-web',
    'desktop',
    'agent-manager',
    'slack',
    'security-remediation',
    '',
    undefined,
  ])('rejects %s', origin => {
    expect(isUnattendedReadOnlyReviewOrigin(origin)).toBe(false);
  });

  it('identifies only the replay origin', () => {
    expect(isCodeReviewReplayOrigin(CODE_REVIEW_REPLAY_ORIGIN)).toBe(true);
    expect(isCodeReviewReplayOrigin(CODE_REVIEW_ORIGIN)).toBe(false);
    expect(isCodeReviewReplayOrigin('cloud-agent-web')).toBe(false);
    expect(isCodeReviewReplayOrigin(undefined)).toBe(false);
  });

  it.each([CODE_REVIEW_ORIGIN, CODE_REVIEW_REPLAY_ORIGIN])(
    'disables project configuration and external skills for %s',
    origin => {
      expect(kiloServerEnvForOrigin(origin)).toEqual({
        KILO_DISABLE_PROJECT_CONFIG: '1',
        KILO_DISABLE_EXTERNAL_SKILLS: '1',
      });
    }
  );

  it('leaves other origins without the review server environment', () => {
    expect(kiloServerEnvForOrigin('cloud-agent-web')).toEqual({});
    expect(kiloServerEnvForOrigin(undefined)).toEqual({});
  });
});
