import { describe, expect, it } from 'vitest';

import * as universalLinks from './index';
import { KILO_WEB_ORIGIN, SESSION_DETAIL_WEB_PATH, UNIVERSAL_LINK_ROUTES } from './routes';
import {
  SESSION_RESUME_ANCHOR_PARAM,
  anchorPosition,
  resolveIncomingResume,
  sessionResumeUrl,
} from './resume-link';

const WEB = 'https://app.kilo.ai';
const SESSION_ID = 'ses_1';
const ANCHOR_ID = 'msg_42';

describe('sessionResumeUrl', () => {
  it('builds the https link without an anchor', () => {
    expect(sessionResumeUrl({ sessionId: SESSION_ID })).toBe(`${WEB}/cloud/sessions/ses_1`);
  });

  it('appends the anchor query for a non-empty anchor', () => {
    expect(sessionResumeUrl({ sessionId: SESSION_ID, anchorMessageId: ANCHOR_ID })).toBe(
      `${WEB}/cloud/sessions/ses_1?at=msg_42`
    );
  });

  it('omits the query for a null, undefined or empty anchor', () => {
    const base = `${WEB}/cloud/sessions/ses_1`;
    expect(sessionResumeUrl({ sessionId: SESSION_ID, anchorMessageId: null })).toBe(base);
    expect(sessionResumeUrl({ sessionId: SESSION_ID, anchorMessageId: undefined })).toBe(base);
    expect(sessionResumeUrl({ sessionId: SESSION_ID, anchorMessageId: '' })).toBe(base);
  });

  it('percent-encodes the id and the anchor exactly once', () => {
    const url = sessionResumeUrl({ sessionId: 'ses/1', anchorMessageId: 'msg 2' });
    expect(url).toBe(`${WEB}/cloud/sessions/ses%2F1?at=msg%202`);
    expect(url).not.toContain('%252F');
    expect(url).not.toContain('%2520');
  });

  it('uses the anchor parameter name the parser reads', () => {
    expect(SESSION_RESUME_ANCHOR_PARAM).toBe('at');
    expect(sessionResumeUrl({ sessionId: SESSION_ID, anchorMessageId: ANCHOR_ID })).toContain(
      `?${SESSION_RESUME_ANCHOR_PARAM}=`
    );
  });
});

describe('drift prevention', () => {
  it('derives resume links from the universal-link origin and session route pattern', () => {
    const route = UNIVERSAL_LINK_ROUTES.find(row => row.webPath === SESSION_DETAIL_WEB_PATH);
    expect(route?.appPath).toBe('/(app)/agent-chat/<1>');
    expect(KILO_WEB_ORIGIN).toBe(WEB);

    const url = sessionResumeUrl({ sessionId: SESSION_ID, anchorMessageId: ANCHOR_ID });
    expect(url).toBe(
      `${KILO_WEB_ORIGIN}${SESSION_DETAIL_WEB_PATH.slice(0, -1)}${SESSION_ID}?at=${ANCHOR_ID}`
    );
    expect(resolveIncomingResume(url)).toEqual({
      href: '/(app)/agent-chat/ses_1',
      anchorMessageId: ANCHOR_ID,
    });
  });
});

describe('resolveIncomingResume', () => {
  it('returns the agent-chat href and the anchor for the session link', () => {
    expect(resolveIncomingResume(`${WEB}/cloud/sessions/ses_1?at=msg_42`)).toEqual({
      href: '/(app)/agent-chat/ses_1',
      anchorMessageId: 'msg_42',
    });
  });

  it('returns the href with a null anchor for a session link without at', () => {
    expect(resolveIncomingResume('kiloapp:///cloud/sessions/ses_1')).toEqual({
      href: '/(app)/agent-chat/ses_1',
      anchorMessageId: null,
    });
  });

  it('wraps the other rows with a null anchor', () => {
    expect(resolveIncomingResume(`${WEB}/profile`)).toEqual({
      href: '/(app)/(tabs)/(3_profile)',
      anchorMessageId: null,
    });
  });

  it('returns null exactly where resolveIncomingUrl does', () => {
    for (const raw of ['https://evil.example.com/cloud/sessions/ses_1?at=msg_42', 'not a url']) {
      expect(resolveIncomingResume(raw)).toBeNull();
    }
  });
});

describe('anchorPosition', () => {
  const ORDERED = ['msg_1', 'msg_2', 'msg_3'] as const;

  it('returns the index of an exact hit', () => {
    expect(anchorPosition(ORDERED, 'msg_2')).toBe(1);
    expect(anchorPosition(ORDERED, 'msg_1')).toBe(0);
    expect(anchorPosition(ORDERED, 'msg_3')).toBe(2);
  });

  it('returns null for an id absent from the list', () => {
    expect(anchorPosition(ORDERED, 'msg_404')).toBeNull();
  });

  it('returns null for an empty list', () => {
    expect(anchorPosition([], 'msg_1')).toBeNull();
  });

  it('returns null for an empty anchor', () => {
    expect(anchorPosition(ORDERED, '')).toBeNull();
  });
});

describe('universal-links entry point', () => {
  it('names the resume-link interface from index.ts', () => {
    expect(universalLinks.SESSION_RESUME_ANCHOR_PARAM).toBe('at');
    expect(universalLinks.sessionResumeUrl).toBe(sessionResumeUrl);
    expect(universalLinks.resolveIncomingResume).toBe(resolveIncomingResume);
    expect(universalLinks.anchorPosition).toBe(anchorPosition);
  });
});
