import { POST } from './route';

test('refuses retired issuance without reading the proof', async () => {
  const request = new Request('http://localhost:3000/api/device-auth/codes', {
    method: 'POST',
    headers: { Authorization: 'Bearer unused-test-proof' },
    body: '{',
  });
  const response = await POST(request);
  expect(response.status).toBe(410);
  expect(await response.text()).toBe('{"error":"LEGACY_CREDENTIAL_ISSUANCE_RETIRED"}');
  expect(request.bodyUsed).toBe(false);
});
