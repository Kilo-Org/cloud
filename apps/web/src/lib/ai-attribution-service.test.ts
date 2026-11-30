import { installServerSecretRead } from '@kilocode/web-shared/lib/server-secret';
import { getFileAttributionEvents } from './ai-attribution-service';

const fixture = {
  organization_id: 'org-example',
  project_id: 'project-example',
  file_path: 'a.ts',
};
const originalRead = globalThis.__kilocodeServerSecretRead;

afterEach(() => {
  globalThis.__kilocodeServerSecretRead = originalRead;
  jest.restoreAllMocks();
});

it('keeps the legacy attribution authorization header bytes', async () => {
  const env = 'fixture-env-key';
  jest.replaceProperty(process, 'env', { ...process.env, AI_ATTRIBUTION_ADMIN_SECRET: env });
  const fetch = jest
    .spyOn(globalThis, 'fetch')
    .mockResolvedValue(new Response(null, { status: 503 }));

  await expect(getFileAttributionEvents(fixture)).rejects.toThrow(
    'AI Attribution service error (503)'
  );
  expect(fetch).toHaveBeenCalledWith(
    expect.any(String),
    expect.objectContaining({ method: 'GET' })
  );
  expect(new Headers(fetch.mock.calls[0]?.[1]?.headers).get('x-admin-secret')).toBe(env);
});

it('sends nothing when the selected credential cannot be read', async () => {
  const fetch = jest.spyOn(globalThis, 'fetch').mockResolvedValue(new Response());
  installServerSecretRead(
    Object.assign(
      async () => {
        throw new Error('selected read unavailable');
      },
      { fromSts: () => true }
    )
  );

  await expect(getFileAttributionEvents(fixture)).rejects.toThrow('selected read unavailable');
  expect(fetch).not.toHaveBeenCalled();
});

it('does not send or disclose a malformed selected authorization value', async () => {
  const fetch = jest.spyOn(globalThis, 'fetch').mockResolvedValue(new Response());
  installServerSecretRead(
    Object.assign(async () => 'attribution-first\r\nattribution-second', { fromSts: () => true })
  );

  await expect(getFileAttributionEvents(fixture)).rejects.toThrow(
    /^AI Attribution authorization header is invalid$/
  );
  expect(fetch).not.toHaveBeenCalled();
});
