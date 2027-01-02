import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { observeSDKSource } from './perf-sdk-hooks.mjs';

function withFixture(source, run) {
  const directory = mkdtempSync(join(tmpdir(), 'session-sync-hooks-'));
  const file = join(directory, 'module.mjs');
  writeFileSync(file, source);
  return Promise.resolve()
    .then(() => run(file))
    .finally(() => rmSync(directory, { recursive: true, force: true }));
}

test('observeSDKSource instruments the current SDK dequeue and projection anchors', async () => {
  await withFixture(
    [
      'export function run(item, state) {',
      '  const frame = liveEnvelopeSchema.parse(JSON.parse(item.data));',
      '  return projectNativeEvent(state.messages, frame, state.session);',
      '}',
    ].join('\n'),
    async file => {
      const events = [];
      const items = [];
      const state = { messages: ['message'], session: { id: 'session' } };
      globalThis.liveEnvelopeSchema = {
        parse(value) {
          events.push(['parse', value]);
          return value;
        },
      };
      globalThis.projectNativeEvent = (messages, frame, session) => {
        events.push(['project', messages, frame, session]);
        return { frame };
      };
      observeSDKSource(file, (stage, input) => {
        events.push(['stage', stage, input]);
        items.push(input);
      });
      const { run } = await import(pathToFileURL(file).href);
      const payload = '{"type":"events"}';
      const result = run({ data: payload }, state);
      assert.deepEqual(result, { frame: { type: 'events' } });
      assert.deepEqual(items, [payload, { type: 'events' }, { type: 'events' }]);
      assert.deepEqual(events, [
        ['stage', 'dequeue', payload],
        ['parse', { type: 'events' }],
        ['stage', 'projection_start', { type: 'events' }],
        ['project', ['message'], { type: 'events' }, { id: 'session' }],
        ['stage', 'projection_end', { type: 'events' }],
      ]);
    }
  );
});

test('observeSDKSource rejects the stale envelopeSchema anchor', async () => {
  await withFixture(
    [
      'export function run(item, state) {',
      '  const frame = envelopeSchema.parse(JSON.parse(data));',
      '  return projectNativeEvent(state.messages, frame, state.session);',
      '}',
    ].join('\n'),
    async file => {
      observeSDKSource(file, () => {});
      await assert.rejects(import(pathToFileURL(file).href), error => {
        assert.match(error.message, /SDK instrumentation anchor changed; review the pinned source/);
        return true;
      });
    }
  );
});
