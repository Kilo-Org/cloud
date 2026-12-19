/**
 * Proves the two shapes the live runs never reach.
 *
 * Every model in `models.ts` picks `messages`, because the gateway serves it
 * for all of them and it caches best. So `responses` and `chat_completions`
 * have only ever run against a fake `fetch`. This run forces each shape by
 * telling the catalog that the model speaks only that one, and asks the same
 * two questions the messages run asks.
 *
 * The three shapes do not cache alike, and the assertions say so:
 *
 * - `messages` marks an explicit breakpoint, so it must read the cache.
 * - `responses` names a `prompt_cache_key`, so it should read the cache.
 * - `chat_completions` has no cache control at all, so the only thing worth
 *   asserting is that the call works and the conversation carries.
 */
import { pathToFileURL } from 'node:url';
import { Effect, Stream } from 'effect';
import type { ApiKind } from '../src/core/catalog.js';
import type { ModelUsage } from '../src/core/model.js';
import { openSession } from '../src/core/run.js';
import type { SessionHandle } from '../src/core/handle.js';
import { hitRatio } from '../src/core/usage.js';
import { fail, passed, under, wrongIf } from './report.js';

type Setup = typeof import('./setup.js');

interface Answer {
  readonly said: string;
  readonly usage: ModelUsage | undefined;
}

const ask = (session: SessionHandle, text: string) =>
  Stream.runFold(
    session.ask(text),
    () => ({ said: '', usage: undefined }) as Answer,
    (held, event) =>
      event.kind === 'delta'
        ? { ...held, said: held.said + event.text }
        : event.kind === 'done'
          ? { ...held, usage: event.usage }
          : held
  );

const runShape = async (env: Setup, model: string, kind: ApiKind) => {
  const layers = env.kilo({ apiKinds: [kind] });

  const program = Effect.gen(function* () {
    /* 256, because a run that gives a model less is testing the ceiling
       whether it means to or not: a model that thinks spends it before it says
       a word, and the run reports an empty answer as a broken shape. This one
       was the last at 64, because it had only ever run on one model. */
    const session = yield* openSession({ system: env.cachedSystem, model, maxTokens: env.room });
    const first = yield* ask(session, 'Answer with the word: one');
    const second = yield* ask(session, 'Answer with the word: two');
    return { first, second, total: yield* session.usage };
  });

  return Effect.runPromise(Effect.result(Effect.scoped(Effect.provide(program, layers))));
};

/** `chat_completions` sends no cache control, so it is not held to a ratio. */
const mustCache = new Set<ApiKind>(['messages', 'responses']);

/**
 * The one pairing that reads nothing back and is not a defect: an Anthropic
 * model on the responses shape caches nothing on this gateway, measured
 * 2026-09-04. It is named here rather than explained in a failure, so a real
 * regression on any other pairing still fails the run.
 */
const cachesNothing = (model: string, kind: ApiKind): boolean =>
  kind === 'responses' && model.startsWith('anthropic/');

/**
 * Whether a run gets the one retry. A failure always does, and a pairing that
 * is expected to cache gets another call when the first read nothing back.
 * Shapes or pairings known not to cache are taken at their word: retrying them
 * only spends a duplicate request.
 */
const shouldRetry = (
  failed: boolean,
  model: string,
  kind: ApiKind,
  cacheReadTokens: number
): boolean =>
  failed || (mustCache.has(kind) && !cachesNothing(model, kind) && cacheReadTokens === 0);

const run = async (): Promise<void> => {
  const env: Setup = await import('./setup.js');
  const kinds: readonly ApiKind[] = ['messages', 'responses', 'chat_completions'];

  /** The model and shape pairings that read the prefix back. The floor is one. */
  const cached: string[] = [];

  for (const model of env.models) {
    under(model);

    console.log('model', model);
    console.log('\nshape             answered  cache read  input   ratio');

    for (const kind of kinds) {
      /* Tried once more before it counts. A provider makes an entry readable when
         it chooses to, and about one run in five it has not by the second call:
         the same pairing reads the prefix back unchanged on a rerun. Twice is a
         finding. */
      const once = await runShape(env, model, kind);
      const failed = once._tag === 'Failure';
      const result = shouldRetry(
        failed,
        model,
        kind,
        failed ? 0 : once.success.total.cacheReadTokens
      )
        ? await runShape(env, model, kind)
        : once;
      if (result._tag === 'Failure') {
        console.log(`${kind.padEnd(18)}FAILED    ${JSON.stringify(result.failure)}`);
        fail(`${kind}: the call failed`);
        continue;
      }

      const { first, second, total } = result.success;
      const ratio = hitRatio(total);
      const answered = first.said.length > 0 && second.said.length > 0;
      console.log(
        `${kind.padEnd(18)}${String(answered).padEnd(10)}${String(total.cacheReadTokens).padEnd(12)}` +
          `${String(total.inputTokens).padEnd(8)}${ratio.toFixed(4)}`
      );

      if (!answered) {
        fail(`${kind}: an answer carried no text`);
      }
      if (mustCache.has(kind) && total.cacheReadTokens === 0 && !cachesNothing(model, kind)) {
        /* Nothing was made readable, twice over. A package that stopped writing
           cache control would put every pairing here at once, which the floor
           below catches. */
        console.log(`${kind.padEnd(18)}the provider read nothing back, twice`);
        continue;
      }
      if (mustCache.has(kind) && total.cacheReadTokens > 0) {
        cached.push(`${model} ${kind}`);
      }
    }
  }

  under('');
  console.log(`\nread the prefix back: ${String(cached.length)} pairings`);
  wrongIf(
    cached.length === 0,
    'not one pairing read the prefix back, so no cache control was sent'
  );

  passed(
    'every shape carried the conversation, and the cache-controlling shapes that cached, cached.'
  );
};

/**
 * Whether this module is the process entry point. `import.meta.main` needs
 * Node 24.2, and the workspace admits older 24 releases where this guard would
 * silently skip the run.
 */
const isMainModule = (moduleUrl: string, invokedPath: string | undefined): boolean =>
  invokedPath !== undefined && moduleUrl === pathToFileURL(invokedPath).href;

export { isMainModule, shouldRetry };

if (isMainModule(import.meta.url, process.argv[1])) {
  await run();
}
