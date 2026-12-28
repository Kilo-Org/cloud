import assert from 'node:assert/strict';
import test from 'node:test';
import { main } from '../kilo-read.mjs';
import { parsePylonArgs } from './pylon.mjs';

const ORIGIN = 'https://internal-read-proxy.kiloapps.io';
const TOKEN = ['kilo_irp', 'pylon', 'P'.repeat(43)].join('_');
const NOW = Date.parse('2026-12-17T20:00:00.000Z');

test('pylon search builds a bounded window and forwards only its own flags', () => {
  assert.deepEqual(
    parsePylonArgs(
      [
        'search',
        '--days',
        '30',
        '--time-field',
        'created_at',
        '--cursor',
        'abc=',
        '--limit',
        '200',
      ],
      ORIGIN,
      NOW
    ).params,
    {
      startTime: '2026-11-17T20:00:00.000Z',
      endTime: '2026-12-17T20:00:00.000Z',
      timeField: 'created_at',
      cursor: 'abc=',
      limit: 200,
    }
  );
  assert.deepEqual(parsePylonArgs(['get', '29604'], ORIGIN, NOW).params, { issueId: '29604' });
  assert.deepEqual(
    parsePylonArgs(['messages', '4321', '--limit', '5', '--cursor', 'page~2.a%3D'], ORIGIN, NOW)
      .params,
    { cursor: 'page~2.a%3D', issueId: '4321', limit: 5 }
  );
  for (const args of [
    ['search', '--days', '36'],
    ['search', '--time-field', 'closed_at'],
    ['search', 'extra'],
    ['get'],
    ['get', '1', '2'],
    ['get', '1', '--days', '3'],
    ['get', '1', '--limit', '10'],
    ['get', '1', '--cursor', 'abc'],
    ['messages'],
    ['messages', '1', '--days', '3'],
    ['messages', '1', '--limit', '101'],
    ['other'],
  ]) {
    assert.throws(() => parsePylonArgs(args, ORIGIN, NOW), undefined, args.join(' '));
  }
});

test('pylon messages posts with the pylon token to the messages route', async t => {
  const previous = process.env.KILO_READ_PYLON_TOKEN;
  process.env.KILO_READ_PYLON_TOKEN = TOKEN;
  t.after(() => {
    if (previous === undefined) delete process.env.KILO_READ_PYLON_TOKEN;
    else process.env.KILO_READ_PYLON_TOKEN = previous;
  });
  const requests = [];
  const output = [];
  await main(
    ['pylon', 'messages', '4321', '--origin', ORIGIN, '--json'],
    async (url, init) => {
      requests.push({ url: String(url), token: init.headers.authorization, body: init.body });
      return Response.json({ status: 'ok', durationMs: 1, messages: [] });
    },
    { write: text => output.push(text) }
  );
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, `${ORIGIN}/v1/pylon/issues/messages`);
  assert.equal(requests[0].token, `Bearer ${TOKEN}`);
  assert.deepEqual(JSON.parse(requests[0].body), { issueId: '4321' });
  assert.match(output.join(''), /"messages": \[\]/);
});

test('pylon get posts with the pylon token to the get route', async t => {
  const previous = process.env.KILO_READ_PYLON_TOKEN;
  process.env.KILO_READ_PYLON_TOKEN = TOKEN;
  t.after(() => {
    if (previous === undefined) delete process.env.KILO_READ_PYLON_TOKEN;
    else process.env.KILO_READ_PYLON_TOKEN = previous;
  });
  const requests = [];
  const output = [];
  await main(
    ['pylon', 'get', '29604', '--origin', ORIGIN, '--json'],
    async (url, init) => {
      requests.push({ url: String(url), token: init.headers.authorization, body: init.body });
      return Response.json({
        status: 'ok',
        durationMs: 1,
        issue: {
          id: 'issue-1',
          number: 29604,
          updatedAt: '2026-12-17T20:00:00Z',
          state: 'new',
          type: 'conversation',
          numberOfTouches: 1,
          title: 'Cannot top up',
        },
      });
    },
    { write: text => output.push(text) }
  );
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, `${ORIGIN}/v1/pylon/issues/get`);
  assert.equal(requests[0].token, `Bearer ${TOKEN}`);
  assert.deepEqual(JSON.parse(requests[0].body), { issueId: '29604' });
  assert.match(output.join(''), /"number": 29604/);
});
