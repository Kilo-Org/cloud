import { describe, expect, it } from 'vitest';

import {
  AGENTS_SESSIONS_HISTORY_HREF,
  AGENTS_SESSIONS_HREF,
  AGENTS_SESSIONS_INDEX_HREF,
  AGENTS_SESSIONS_PATH,
  agentsSessionsExit,
} from './agents-sessions-route';

describe('Agents sessions route destinations', () => {
  it('derives every sessions destination from the canonical path', () => {
    expect(AGENTS_SESSIONS_HREF).toBe(AGENTS_SESSIONS_PATH);
    expect(AGENTS_SESSIONS_INDEX_HREF).toEqual({ pathname: AGENTS_SESSIONS_PATH, params: {} });
    expect(AGENTS_SESSIONS_HISTORY_HREF).toBe(`${AGENTS_SESSIONS_PATH}/history`);
  });
});

describe('agentsSessionsExit', () => {
  it('dismisses back to the tabs route while the sessions route is beneath', () => {
    expect(agentsSessionsExit({ currentIndex: 1 })).toBe('dismiss');
    expect(agentsSessionsExit({ currentIndex: 3 })).toBe('dismiss');
  });

  it('takes the screen’s place when it is its stack’s only route', () => {
    expect(agentsSessionsExit({ currentIndex: 0 })).toBe('replace');
  });
});
