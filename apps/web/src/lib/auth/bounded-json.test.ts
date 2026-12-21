import { BoundedJsonTooLargeError, readBoundedJson } from './bounded-json';

function requestWithBody(body: string, headers: Record<string, string> = {}): Request {
  return new Request('http://localhost:3000/api/auth/native/otp', {
    method: 'POST',
    body,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

describe('readBoundedJson', () => {
  it('parses a JSON body inside the bound', async () => {
    await expect(
      readBoundedJson(requestWithBody('{"email":"a@example.com"}'), 1024)
    ).resolves.toEqual({
      email: 'a@example.com',
    });
  });

  it('resolves undefined for a body that is not JSON', async () => {
    await expect(readBoundedJson(requestWithBody('{'), 1024)).resolves.toBeUndefined();
  });

  it('refuses a streamed body past the bound even with no Content-Length', async () => {
    const body = JSON.stringify({ pad: 'x'.repeat(2048) });
    await expect(readBoundedJson(requestWithBody(body), 1024)).rejects.toBeInstanceOf(
      BoundedJsonTooLargeError
    );
  });

  it('refuses on a declared Content-Length past the bound', async () => {
    await expect(
      readBoundedJson(requestWithBody('{}', { 'content-length': '99999' }), 1024)
    ).rejects.toBeInstanceOf(BoundedJsonTooLargeError);
  });
});
