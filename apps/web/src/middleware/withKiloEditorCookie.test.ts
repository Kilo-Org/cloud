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
  test('sets the editor source cookie on an ordinary page', async () => {
    const response = await run('http://localhost:3000/profile?source=vscode');
    const cookies = response?.headers.getSetCookie() ?? [];
    expect(cookies.some(cookie => cookie.startsWith(`${EDITOR_SOURCE_COOKIE_NAME}=vscode`))).toBe(
      true
    );
  });

  test('writes no cookie on the state-free UTS start and reset-browser routes', async () => {
    for (const url of [
      'http://localhost:3000/api/auth/uts/start?source=vscode',
      'http://localhost:3000/api/auth/uts/start/?source=vscode',
      'http://localhost:3000/api/auth/uts/start?source=vscode&callbackPath=%2Fprofile',
      'http://localhost:3000/api/auth/uts/start/?source=vscode&callbackPath=%2Fprofile',
      'http://localhost:3000/api/auth/uts/reset-browser?source=vscode',
      'http://localhost:3000/api/auth/uts/reset-browser/?source=vscode',
    ]) {
      const response = await run(url);
      expect(response?.headers.getSetCookie() ?? []).toEqual([]);
    }
  });
});
