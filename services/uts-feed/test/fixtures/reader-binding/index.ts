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
import { FIXTURE_KEY_HEADER } from './protocol';

const Props = z.strictObject({
  caller: z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/),
  fixtureOrigin: z.string().regex(/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/),
  fixtureKey: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
});
const EncodedList = z.looseObject({ list: z.string().regex(/^[A-Za-z0-9_-]+$/) });
const REFUSED = { status: 'refused' } as const;
const UNAVAILABLE = { status: 'unavailable', retryAfterSeconds: 5 } as const;

/** RPC bridge to the loopback driver that owns the signed fixture and observes each read. */
export class FeedReader extends WorkerEntrypoint<unknown> implements FeedReaderBinding {
  async #read<Schema extends z.ZodType>(path: string, schema: Schema) {
    const props = Props.safeParse(this.ctx.props);
    if (!props.success) return REFUSED;
    try {
      const response = await fetch(`${props.data.fixtureOrigin}${path}`, {
        headers: { [FIXTURE_KEY_HEADER]: props.data.fixtureKey },
        redirect: 'manual',
        signal: AbortSignal.timeout(1000),
      });
      if (!response.ok) {
        await response.body?.cancel();
        return response.status === 403 ? REFUSED : UNAVAILABLE;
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
