import { NextRequest, NextResponse } from 'next/server';
import type { NextFetchEvent } from 'next/server';
import { withKiloEditorCookie } from './withKiloEditorCookie';
import { EDITOR_SOURCE_COOKIE_NAME } from '@/lib/editorSource.client';

const nextFetchEvent = {} as NextFetchEvent;

function run(url: string) {
  const middleware = withKiloEditorCookie(async () => NextResponse.next());
  const request = Object.assign(new NextRequest(url), { nextauth: { token: null } });
  return middleware(request, nextFetchEvent);
}

describe('withKiloEditorCookie', () => {
  test('sets the editor source cookie with canonical attributes', async () => {
    const response = await run('https://example.test/profile?source=vscode');
    const cookies = response?.headers.getSetCookie() ?? [];
    const cookie = cookies.find(cookie => cookie.startsWith(`${EDITOR_SOURCE_COOKIE_NAME}=vscode`));

    expect(cookie).toBeDefined();
    expect(cookie).toContain('Path=/');
    expect(cookie).toContain('Max-Age=31536000');
    expect(cookie).toContain('SameSite=Lax');
    expect(cookie).not.toContain('HttpOnly');
  });

  test('encodes the editor source value exactly once', async () => {
    const response = await run('https://example.test/profile?source=visual%20studio');
    const cookies = response?.headers.getSetCookie() ?? [];
    const cookie = cookies.find(cookie =>
      cookie.startsWith(`${EDITOR_SOURCE_COOKIE_NAME}=visual%20studio`)
    );

    expect(cookie).toBeDefined();
    expect(cookie).not.toContain('visual%2520studio');
  });

  test('writes no cookie on the state-free UTS start and reset-browser routes', async () => {
    for (const url of [
      'https://example.test/api/auth/uts/start?source=vscode',
      'https://example.test/api/auth/uts/start/?source=vscode',
      'https://example.test/api/auth/uts/start///?source=vscode',
      'https://example.test/api/%61uth/uts/start?source=vscode',
      'https://example.test/api/%61uth/uts/start/?source=vscode',
      'https://example.test/api/auth/uts/start?source=vscode&callbackPath=%2Fprofile',
      'https://example.test/api/auth/uts/start/?source=vscode&callbackPath=%2Fprofile',
      'https://example.test/api/auth/uts/reset-browser?source=vscode',
      'https://example.test/api/auth/uts/reset-browser/?source=vscode',
      'https://example.test/api/auth/uts/reset-browser///?source=vscode',
      'https://example.test/api/%61uth/uts/reset-browser?source=vscode',
      'https://example.test/api/%61uth/uts/reset-browser/?source=vscode',
    ]) {
      const response = await run(url);
      expect(response?.headers.getSetCookie() ?? []).toEqual([]);
    }
  });

  test('writes no cookie on encoded-slash spellings of the state-free UTS routes', async () => {
    const encodedSlashUrls = [
      'https://example.test/api/auth/uts/start%2F?source=vscode',
      'https://example.test/api/auth/uts/start%2f?source=vscode',
      'https://example.test/api/auth/uts/start%2F%2F?source=vscode',
      'https://example.test/api/auth/uts/start%2F/?source=vscode',
      'https://example.test/api/auth/uts/start/%2F?source=vscode',
      'https://example.test/api/auth/uts%2Fstart?source=vscode',
      'https://example.test/api/auth/uts%2Fstart%2F?source=vscode',
      'https://example.test/api/%61uth/uts/start%2F?source=vscode',
      'https://example.test/api/auth/uts/start%2F?source=vscode&callbackPath=%2Fprofile',
      'https://example.test/api/auth/uts/reset-browser%2F?source=vscode',
      'https://example.test/api/auth/uts/reset-browser%2f?source=vscode',
      'https://example.test/api/auth/uts/reset-browser%2F%2F?source=vscode',
      'https://example.test/api/auth/uts/reset-browser%2F/?source=vscode',
      'https://example.test/api/auth/uts/reset-browser/%2F?source=vscode',
      'https://example.test/api/auth/uts%2Freset-browser?source=vscode',
      'https://example.test/api/auth/uts%2Freset-browser%2F?source=vscode',
      'https://example.test/api/%61uth/uts/reset-browser%2F?source=vscode',
    ];

    for (const url of encodedSlashUrls) {
      const response = await run(url);
      expect(response?.headers.getSetCookie() ?? []).toEqual([]);
    }
  });
});
