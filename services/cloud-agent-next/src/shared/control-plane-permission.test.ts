import { describe, expect, it } from 'vitest';
import {
  INTERACTIVE_SESSION_ORIGINS,
  SANDBOX_INTERACTION_POLICIES,
  isInteractiveSessionOrigin,
} from './control-plane-permission.js';

describe('isInteractiveSessionOrigin', () => {
  it('treats the web and desktop clients as interactive', () => {
    expect(isInteractiveSessionOrigin('cloud-agent-web')).toBe(true);
    // A hosted IDE session has a person who can answer a question or approve a
    // CLI-enforced human permission, so the runtime must wait for them.
    expect(isInteractiveSessionOrigin('desktop')).toBe(true);
    // IDE sessions created by the Agent Manager Session Host are supervised by
    // a local user who can answer questions and approve permissions.
    expect(isInteractiveSessionOrigin('agent-manager')).toBe(true);
  });

  it('keeps unattended origins non-interactive', () => {
    for (const origin of [
      'code-review',
      'code-review-replay',
      'security-remediation',
      'slack',
      'api',
      undefined,
    ]) {
      expect(isInteractiveSessionOrigin(origin)).toBe(false);
    }
  });

  it('treats every canonical interactive origin as interactive', () => {
    expect(INTERACTIVE_SESSION_ORIGINS).toEqual(['cloud-agent-web', 'desktop', 'agent-manager']);
    for (const origin of INTERACTIVE_SESSION_ORIGINS) {
      expect(isInteractiveSessionOrigin(origin)).toBe(true);
    }
  });

  it('keeps the canonical interaction policy vocabulary tagged', () => {
    expect(SANDBOX_INTERACTION_POLICIES).toEqual(['unattended', 'interactive']);
  });
});
