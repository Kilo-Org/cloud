import { describe, expect, it } from 'vitest';

import { isComposerRouteName } from '@/components/agents/new-session-navigation-outcome';
import {
  getNewAgentSessionPath,
  NEW_SESSION_PATH,
  NEW_SESSION_ROUTE_NAME,
} from '@/components/agents/session-list-routes';

describe('getNewAgentSessionPath', () => {
  it('routes personal sessions to the new agent screen', () => {
    expect(getNewAgentSessionPath(null)).toBe('/(app)/agent-chat/new');
  });

  it('preserves the organization context', () => {
    expect(getNewAgentSessionPath('org_123')).toBe('/(app)/agent-chat/new?organizationId=org_123');
  });

  it('appends the transient run-on preselection with or without an organization', () => {
    expect(getNewAgentSessionPath(null, { preselectRunOn: 'cloud' })).toBe(
      '/(app)/agent-chat/new?preselectRunOn=cloud'
    );
    expect(getNewAgentSessionPath('org_123', { preselectRunOn: 'computer' })).toBe(
      '/(app)/agent-chat/new?organizationId=org_123&preselectRunOn=computer'
    );
  });

  it('encodes organization and run-on values with reserved characters', () => {
    expect(getNewAgentSessionPath('org 123&team=1', { preselectRunOn: 'cloud agent' })).toBe(
      '/(app)/agent-chat/new?organizationId=org%20123%26team%3D1&preselectRunOn=cloud%20agent'
    );
  });
});

describe('new-session route constants', () => {
  it('keeps the composer path derived from the registered route name', () => {
    expect(NEW_SESSION_ROUTE_NAME).toBe('agent-chat/new');
    expect(NEW_SESSION_PATH).toBe('/(app)/agent-chat/new');
    expect(NEW_SESSION_PATH).toBe(`/(app)/${NEW_SESSION_ROUTE_NAME}`);
  });

  it('recognizes the shared route name and path as the composer', () => {
    expect(isComposerRouteName(NEW_SESSION_ROUTE_NAME)).toBe(true);
    expect(isComposerRouteName(NEW_SESSION_PATH)).toBe(true);
  });
});
