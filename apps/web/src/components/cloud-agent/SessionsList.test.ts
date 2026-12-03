import * as React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { SessionsList, type SessionsListItem } from './SessionsList';

Object.assign(globalThis, { React });

it('shows the maintenance badge only on a maintenance row in the live sessions list', () => {
  const fixture = {
    createdAt: '2026-01-01T00:00:00Z',
    createdOnPlatform: 'cloud-agent',
    repository: null,
    mode: '',
  } as const;
  const sessions: SessionsListItem[] = [
    {
      ...fixture,
      sessionId: 'ses_maintenance',
      prompt: 'Maintenance fixture',
      chatKind: 'maintenance',
    },
    { ...fixture, sessionId: 'ses_user', prompt: 'Ordinary fixture', chatKind: 'user' },
  ];
  const html = renderToStaticMarkup(React.createElement(SessionsList, { sessions }));
  const rows = html.split('</a>');
  expect(rows[0]).toContain('Maintenance fixture');
  expect(rows[0]).toContain('Auto fix');
  expect(rows[1]).toContain('Ordinary fixture');
  expect(rows[1]).not.toContain('Auto fix');
});
