import { expect, it } from 'vitest';

import { contentSecurityPolicy } from './remote-mcp-app';

it.each([
  'http://127.0.0.1:8080',
  'https://[::1]:3000',
  'https://localhost:3000',
  'ws://socket.example',
  'wss://192.168.1.1',
  'https://169.254.169.254',
  'http://api.example',
])('gives a view no connection to %s, on the local network or without encryption', origin => {
  expect(contentSecurityPolicy({ ui: { csp: { connectDomains: [origin] } } })).toContain(
    "connect-src 'none'"
  );
});
