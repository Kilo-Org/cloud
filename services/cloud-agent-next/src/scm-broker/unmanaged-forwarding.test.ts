import { afterEach, describe, expect, it, vi } from 'vitest';
import { forwardUnmanagedScmRequest } from './unmanaged-forwarding.js';

const logging = vi.hoisted(() => {
  const logger = { withFields: vi.fn(), debug: vi.fn(), info: vi.fn(), warn: vi.fn() };
  logger.withFields.mockReturnValue(logger);
  return logger;
});
vi.mock('../logger.js', () => ({ logger: logging }));

const uploadPack = 'https://github.com/acme/widgets.git/git-upload-pack';
const infoRefs = 'https://github.com/acme/widgets.git/info/refs?service=git-upload-pack';

afterEach(() => {
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

/**
 * A workspace without task authorization (no GitHub repository) forwards its
 * request untouched, including the caller's own credential. A task workspace
 * keeps the guest denial.
 */
describe('unmanaged SCM forwarding', () => {
  it('forwards an anonymous upload-pack POST unchanged without task authorization', async () => {
    const forward = vi.fn(async (_request: Request) => new Response(null, { status: 200 }));
    vi.stubGlobal('fetch', forward);
    const request = new Request(uploadPack, { method: 'POST', body: '0000synthetic-pack' });

    await forwardUnmanagedScmRequest(request, undefined);

    expect(forward).toHaveBeenCalledExactlyOnceWith(request);
    expect(logging.withFields).not.toHaveBeenCalled();
  });

  it('forwards a caller Authorization header unchanged without task authorization', async () => {
    const forward = vi.fn(async (_request: Request) => new Response(null, { status: 200 }));
    vi.stubGlobal('fetch', forward);
    const request = new Request(uploadPack, {
      method: 'POST',
      headers: { Authorization: 'Bearer guest-token' },
      body: '0000synthetic-pack',
    });

    await forwardUnmanagedScmRequest(request, undefined);

    expect(forward).toHaveBeenCalledExactlyOnceWith(request);
    expect(forward.mock.calls[0]?.[0].headers.get('authorization')).toBe('Bearer guest-token');
  });

  it('keeps the task guest denial for an upload-pack POST', async () => {
    const forward = vi.fn();
    vi.stubGlobal('fetch', forward);

    const response = await forwardUnmanagedScmRequest(
      new Request(uploadPack, { method: 'POST', body: '0000synthetic-pack' }),
      'task'
    );

    expect(response.status).toBe(401);
    expect(forward).not.toHaveBeenCalled();
  });

  it('prepares an anonymous task GET and forwards it with redirect manual', async () => {
    const forward = vi.fn(async (_request: Request) => new Response(null, { status: 200 }));
    vi.stubGlobal('fetch', forward);

    const response = await forwardUnmanagedScmRequest(new Request(infoRefs), 'task');

    expect(response.status).toBe(200);
    expect(forward).toHaveBeenCalledOnce();
    const forwarded = forward.mock.calls[0]?.[0];
    expect(forwarded?.redirect).toBe('manual');
    expect(forwarded?.url).toBe(infoRefs);
  });

  it('keeps the task denial when a task GET fails preparation', async () => {
    const forward = vi.fn();
    vi.stubGlobal('fetch', forward);

    const response = await forwardUnmanagedScmRequest(
      new Request(`${infoRefs}&access_token=synthetic-secret`),
      'task'
    );

    expect(response.status).toBe(401);
    expect(forward).not.toHaveBeenCalled();
    expect(logging.withFields).toHaveBeenCalledWith(
      expect.objectContaining({ failureStage: 'task-request', reason: 'credential_query' })
    );
    expect(JSON.stringify(logging.withFields.mock.calls)).not.toContain('synthetic-secret');
  });
});
