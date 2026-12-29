import { POST } from './route';

test('refuses retired issuance without reading the proof', async () => {
  const request = new Request('http://localhost:3000/api/auth/native/token', {
    method: 'POST',
    headers: { Authorization: 'Bearer unused-test-proof' },
    body: '{',
  });
  const response = await POST(request);
  expect(response.status).toBe(410);
  expect(await response.text()).toBe('{"error":"LEGACY_CREDENTIAL_ISSUANCE_RETIRED"}');
  expect(request.bodyUsed).toBe(false);
});

test('classifies retired legacy issuance before admission', async () => {
  const log = jest.spyOn(console, 'log').mockImplementation(() => {});
  try {
    await POST(
      new Request('http://localhost:3000/api/auth/native/token', {
        method: 'POST',
        headers: {
          'x-kilo-client': 'mobile',
          'x-kilo-app-platform': 'android',
          'x-kilo-app-version': '1.0.16',
        },
      })
    );
    const records = log.mock.calls
      .map(call => JSON.parse(String(call[0])) as Record<string, unknown>)
      .filter(line => line['type'] === 'native_admission');
    expect(records).toEqual([
      {
        type: 'native_admission',
        route: '/api/auth/native/token',
        headerPlatform: 'android',
        headerVersion: '1.0.16',
        admission: 'not_attempted',
        reason: 'legacy_credential_issuance_retired',
        status: 410,
        outcome: 'request_rejected',
      },
    ]);
  } finally {
    log.mockRestore();
  }
});
