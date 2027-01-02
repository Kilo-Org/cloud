import {
  readBoundedResponseBody,
  readBoundedResponseJson,
  readBoundedResponseText,
} from './bounded-response-body';

test('rejects a response that declares a body over the bound', async () => {
  const response = new Response('{}', { headers: { 'content-length': '100' } });

  await expect(readBoundedResponseBody(response, 10)).resolves.toEqual({
    ok: false,
    reason: 'too_large',
  });
});

test('rejects a streamed response body over the bound', async () => {
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('0123456789'));
      controller.close();
    },
  });

  await expect(readBoundedResponseBody(new Response(stream), 5)).resolves.toEqual({
    ok: false,
    reason: 'too_large',
  });
});

test('parses bounded JSON and text responses', async () => {
  await expect(readBoundedResponseJson(new Response('{"ok":true}'), 64)).resolves.toEqual({
    ok: true,
  });
  await expect(readBoundedResponseText(new Response('metrics-line'), 64)).resolves.toBe(
    'metrics-line'
  );
});

test('rejects invalid UTF-8 JSON instead of replacing bytes', async () => {
  const invalidUtf8 = new Uint8Array([0x7b, 0x22, 0xff, 0x22, 0x3a, 0x31, 0x7d]);

  await expect(readBoundedResponseJson(new Response(invalidUtf8), 64)).rejects.toThrow(
    /not valid for encoding utf-8/
  );
});
