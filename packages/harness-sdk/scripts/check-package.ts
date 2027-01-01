import { Effect, Stream } from 'effect';
import type { Layer } from 'effect';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { ModelEvent } from '../src/core/model.js';
import type { SessionHandle } from '../src/core/handle.js';
import type { SessionOptions } from '../src/core/wiring.js';
import type { KiloSetup } from '../src/plugins/kilo.js';

/**
 * Fails when the built package does not import, or does not run.
 *
 * Every test in this repository runs against `src/`. A consumer runs against
 * `dist/`, reached through the `exports` map, and the two are not the same
 * code: typia's validators are compiled into the build, the imports are
 * rewritten, and a subpath that resolves to nothing fails at a consumer's
 * first import with nothing here to have caught it.
 *
 * So this asks each entry point for one name it promises, and then asks one
 * session a question through the built gateway against a `fetch` that answers
 * from memory. That last part is the point: it runs a compiled validator over
 * a stream event, which no other check does.
 *
 * It reads `dist/`, so `pnpm build` runs first.
 */

const root = join(import.meta.dirname, '..');

interface Entry {
  readonly subpath: string;
  readonly promises: readonly string[];
}

/** Every `exports` subpath, and a name a caller reaches it for. */
const entries: readonly Entry[] = [
  { subpath: '.', promises: ['layerKilo', 'openSession', 'ModelClient', 'said'] },
  { subpath: './core', promises: ['ModelClient', 'SessionStore', 'wiringFor', 'makeId'] },
  { subpath: './plugins/fetch', promises: ['webFetch'] },
  { subpath: './plugins/gateway', promises: ['layerKiloGateway'] },
  { subpath: './plugins/prompt', promises: ['assemble', 'layerAssembler'] },
  { subpath: './plugins/remote-model', promises: ['remoteModelClient', 'layerRemoteModel'] },
  {
    subpath: './plugins/remote-mcp',
    promises: ['remoteMcpClient', 'remoteMcpTools', 'mcpToolName'],
  },
  {
    subpath: './plugins/tools',
    promises: ['questionTool', 'settingsTools', 'subagentTool', 'timeTool', 'todoTool'],
  },
  { subpath: './plugins/store/node', promises: ['layerNodeStore'] },
  { subpath: './plugins/store/expo', promises: ['layerExpoStore'] },
  { subpath: './testing', promises: ['checkStore', 'checkAssembler'] },
];

/** What the main entry must not carry, because nobody runs it in production. */
const withheld: Readonly<Record<string, readonly string[]>> = {
  '.': ['checkStore', 'checkAssembler', 'webFetch', 'remoteModelClient', 'layerRemoteModel'],
};

const map = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as {
  exports: Readonly<Record<string, string>>;
};

const broken: string[] = [];

/* The table above is written by hand, and a subpath added to `package.json`
   and not to it is a subpath nothing here loads. Two lines beat remembering. */
const listed = new Set(entries.map(entry => entry.subpath));
const unchecked = Object.keys(map.exports).filter(subpath => !listed.has(subpath));
if (unchecked.length > 0) {
  broken.push(`${unchecked.join(', ')} is in the exports map and not in this check`);
}

/* And an entry point nobody is told about is an entry point nobody imports.
   The README's own table is what is read, not the whole page: a subpath named
   once in a code example is still a subpath missing from the list a consumer
   reads to find out what there is. */
const readme = readFileSync(join(root, 'README.md'), 'utf8');
const table = readme.slice(readme.indexOf('## Entry points'));
const undocumented = Object.keys(map.exports).filter(
  subpath => !table.includes(`\`@kilocode/harness-sdk${subpath.slice(1)}\` |`)
);
if (undocumented.length > 0) {
  broken.push(`${undocumented.join(', ')} is an entry point the README does not name`);
}

const fileOf = (subpath: string): string | undefined => {
  const target = map.exports[subpath];
  return target === undefined ? undefined : join(root, target);
};

const loaded: Record<string, Record<string, unknown>> = {};

for (const entry of entries) {
  const file = fileOf(entry.subpath);
  if (file === undefined) {
    broken.push(`${entry.subpath} is not in the exports map`);
    continue;
  }
  try {
    const imported = (await import(pathToFileURL(file).href)) as Record<string, unknown>;
    loaded[entry.subpath] = imported;
    const missing = entry.promises.filter(name => imported[name] === undefined);
    if (missing.length > 0) {
      broken.push(`${entry.subpath} exports no ${missing.join(', no ')}`);
    }
  } catch (cause) {
    broken.push(`${entry.subpath} does not import: ${String(cause)}`);
  }
}

/* An entry point is what a consumer bundles. A name that leaks back into the
   main one takes its whole file with it, and nothing in a type says so. */
for (const [subpath, names] of Object.entries(withheld)) {
  const entryModule = loaded[subpath];
  const found = names.filter(name => entryModule?.[name] !== undefined);
  if (found.length > 0) {
    broken.push(`${subpath} exports ${found.join(', ')}, which belongs to another entry point`);
  }
}

/** One streamed answer, so a compiled validator has something to read. */
const frames = [
  { type: 'message_start', message: { usage: { input_tokens: 5 } } },
  { type: 'content_block_delta', delta: { text: 'built' } },
  { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 1 } },
]
  .map(frame => `data: ${JSON.stringify(frame)}\n\n`)
  .join('');

const answering = () =>
  Promise.resolve({
    ok: true,
    status: 200,
    text: () => Promise.resolve(''),
    stream: async function* stream() {
      yield frames;
    },
  });

const rootModule = loaded['.'];
if (rootModule === undefined) {
  process.stdout.write(`the built package does not import:\n${broken.join('\n')}\n`);
  process.exit(1);
}

/* The build is supposed to match the types its own source declares, so those
   are what the values coming out of `dist/` are read as. The imports are types
   only, and nothing of `src/` is loaded. */
const layerKilo = rootModule['layerKilo'] as (setup: KiloSetup) => Layer.Layer<never>;
const openSession = rootModule['openSession'] as (
  options: SessionOptions
) => Effect.Effect<SessionHandle, never, never>;

try {
  const said = await Effect.runPromise(
    Effect.scoped(
      Effect.provide(
        Effect.flatMap(openSession({ system: 'sys', model: 'm', maxTokens: 8 }), session =>
          Stream.runFold(
            session.ask('hi'),
            () => '',
            (held: string, event: ModelEvent) => (event.kind === 'delta' ? held + event.text : held)
          )
        ),
        layerKilo({
          baseUrl: 'https://gateway.test',
          org: { kind: 'personal' },
          fetch: answering,
          token: 'tok',
          fallback: { apiKinds: ['messages'] },
        })
      )
    )
  );
  if (said !== 'built') {
    broken.push(`a session built from dist/ answered ${JSON.stringify(said)}, not "built"`);
  }
} catch (cause) {
  broken.push(`a session built from dist/ could not answer: ${String(cause)}`);
}

if (broken.length === 0) {
  process.stdout.write(
    `the built package imports and answers, from all ${String(entries.length)} entry points\n`
  );
  process.exit(0);
}

process.stdout.write(
  `the built package is not what it promises. Check the exports map and the build:\n${broken.join('\n')}\n`
);
process.exit(1);
