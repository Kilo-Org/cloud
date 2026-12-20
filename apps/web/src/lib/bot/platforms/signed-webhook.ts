import type { WebhookOptions } from 'chat';
import { WebhookBodyTooLargeError, readBoundedRawBody } from '@/lib/webhook-body';

export function createSignedWebhookHandler(
  verify: (body: string, request: Request) => Promise<boolean>,
  handleVerified: (body: string, request: Request, options?: WebhookOptions) => Promise<Response>,
  config?: { maxBodyBytes?: number }
) {
  return async (request: Request, options?: WebhookOptions): Promise<Response> => {
    let body: string;
    try {
      body = new TextDecoder().decode(await readBoundedRawBody(request, config?.maxBodyBytes));
    } catch (error) {
      if (error instanceof WebhookBodyTooLargeError) {
        return new Response('Payload too large', { status: 413 });
      }
      throw error;
    }

    const verified = await verify(body, request).catch(() => null);
    if (verified === null) return new Response('Service unavailable', { status: 503 });
    if (!verified) return new Response('Invalid signature', { status: 401 });

    return handleVerified(
      body,
      new Request(request.url, {
        method: request.method,
        headers: request.headers,
        body,
      }),
      options
    );
  };
}
