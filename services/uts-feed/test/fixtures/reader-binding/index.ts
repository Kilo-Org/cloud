import {
  decodeBase64Url,
  FeedListHashSchema,
  FeedReaderBootstrapSchema,
  FeedReaderHeadSchema,
  FeedReaderJwksSchema,
  FeedReaderListSchema,
  type FeedReaderBinding,
} from '@kilocode/uts-contracts';
import { WorkerEntrypoint } from 'cloudflare:workers';
import { z } from 'zod';

const Props = z.strictObject({
  caller: z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/),
  fixtureOrigin: z.string().regex(/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/),
});
const EncodedList = z.looseObject({ list: z.string().regex(/^[A-Za-z0-9_-]+$/) });
const UNAVAILABLE = { status: 'unavailable', retryAfterSeconds: 5 } as const;

/** Local-only RPC bridge. The driver owns the signed fixture and observes each read. */
export class FeedReader extends WorkerEntrypoint<unknown> implements FeedReaderBinding {
  async #read<Schema extends z.ZodType>(path: string, schema: Schema) {
    const props = Props.safeParse(this.ctx.props);
    if (!props.success) return { status: 'refused' } as const;
    try {
      const response = await fetch(`${props.data.fixtureOrigin}${path}`, {
        redirect: 'manual',
        signal: AbortSignal.timeout(1000),
      });
      if (!response.ok) {
        await response.body?.cancel();
        return UNAVAILABLE;
      }
      const body: unknown = await response.json();
      const bytes = EncodedList.safeParse(body);
      return schema.parse(
        bytes.success ? { ...bytes.data, list: decodeBase64Url(bytes.data.list) } : body
      );
    } catch {
      return UNAVAILABLE;
    }
  }

  head() {
    return this.#read('/head', FeedReaderHeadSchema);
  }

  list(hash: unknown) {
    const result = FeedListHashSchema.safeParse(hash);
    if (!result.success) return Promise.resolve({ status: 'not_found' } as const);
    return this.#read(`/list/${result.data}`, FeedReaderListSchema);
  }

  bootstrap() {
    return this.#read('/bootstrap', FeedReaderBootstrapSchema);
  }

  jwks() {
    return this.#read('/jwks', FeedReaderJwksSchema);
  }
}

export default {
  fetch() {
    return new Response(null, { status: 404 });
  },
} satisfies ExportedHandler;
