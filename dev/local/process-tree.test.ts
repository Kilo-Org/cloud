import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  hasNonShellDescendant,
  isShellCommand,
  parseProcStat,
  parseProcessTable,
  snapshotProcFileSystem,
  snapshotProcessTable,
} from './process-tree';

test('parseProcessTable reads pid/ppid/comm columns and skips noise', () => {
  const rows = parseProcessTable(
    ['  501     1 /bin/zsh', '42371 42000 -zsh', 'header junk', '', ' 44496 42371 node'].join('\n')
  );

  assert.deepEqual(rows, [
    { pid: 501, ppid: 1, command: '/bin/zsh' },
    { pid: 42371, ppid: 42000, command: '-zsh' },
    { pid: 44496, ppid: 42371, command: 'node' },
  ]);
});

test('isShellCommand ignores login dashes and absolute paths', () => {
  assert.ok(isShellCommand('-zsh'));
  assert.ok(isShellCommand('/bin/zsh'));
  assert.ok(isShellCommand(' sh '));
  assert.ok(!isShellCommand('node'));
  assert.ok(!isShellCommand('/opt/homebrew/bin/cloudflared'));
  assert.ok(!isShellCommand('shell-service')); // basename must match exactly
});

test('a pane whose only children are leftover shells counts as idle', () => {
  // The §1 repro: wrangler exited, ctrl-c left a second login shell under the
  // pane shell. Restart used to read this as "still shutting down" for 60s.
  const rows = parseProcessTable(['42371 42000 -zsh', '44496 42371 -zsh'].join('\n'));

  assert.equal(hasNonShellDescendant(rows, 42371), false);
});

test('a service under intermediate shell layers counts as running', () => {
  // pnpm runs package scripts through `sh -c`, so the live service is never a
  // depth-1 child: stopping at the first shell would call wrangler idle.
  const rows = parseProcessTable(
    ['42371 42000 -zsh', '44496 42371 sh', '44500 44496 node'].join('\n')
  );

  assert.equal(hasNonShellDescendant(rows, 42371), true);
});

test('reparented grandchildren of a dead supervisor do not count', () => {
  // cloudflared reparented to pid 1 is no longer under the pane — status must
  // not credit the pane for it.
  const rows = parseProcessTable(['42371 42000 -zsh', '9001 1 cloudflared'].join('\n'));

  assert.equal(hasNonShellDescendant(rows, 42371), false);
});

test('hasNonShellDescendant terminates on a self-parented row', () => {
  const rows = parseProcessTable(['42371 42371 -zsh', '44496 42371 -zsh'].join('\n'));

  assert.equal(hasNonShellDescendant(rows, 42371), false);
});

test('parseProcStat parses pid/comm/ppid and rejects malformed lines', () => {
  assert.deepEqual(parseProcStat(42, '42 (node) S 7 1 1 0 -1 4194304'), {
    pid: 42,
    ppid: 7,
    command: 'node',
  });
  // Consecutive spaces must not produce an empty field that becomes ppid 0.
  assert.deepEqual(parseProcStat(42, '42 (node)  S   7 1 1'), {
    pid: 42,
    ppid: 7,
    command: 'node',
  });
  assert.equal(parseProcStat(42, '42 (node) S  '), undefined);
  assert.equal(parseProcStat(42, '42 (node) S x 1'), undefined);
  assert.equal(parseProcStat(42, '42 node) S 7 1'), undefined);
  assert.equal(parseProcStat(42, '42 (node'), undefined);
});

test('snapshotProcFileSystem reads numeric pids and skips malformed or vanished entries', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'proc-tree-'));
  try {
    fs.mkdirSync(path.join(root, '101'));
    fs.writeFileSync(path.join(root, '101', 'stat'), '101 (node) S 1 1 1');
    fs.mkdirSync(path.join(root, '102'));
    fs.writeFileSync(path.join(root, '102', 'stat'), '102 (broken)');
    fs.mkdirSync(path.join(root, '103')); // stat vanished between readdir and read
    fs.mkdirSync(path.join(root, 'self'));
    assert.deepEqual(snapshotProcFileSystem({ procRoot: root }), [
      { pid: 101, ppid: 1, command: 'node' },
    ]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('snapshotProcessTable falls back to proc when ps fails or returns no rows', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'proc-table-'));
  try {
    fs.mkdirSync(path.join(root, '101'));
    fs.writeFileSync(path.join(root, '101', 'stat'), '101 (node) S 1 1 1');
    const fallback = [{ pid: 101, ppid: 1, command: 'node' }];
    assert.deepEqual(
      snapshotProcessTable({
        platform: 'linux',
        procRoot: root,
        ps: () => {
          throw new Error('ps unavailable');
        },
      }),
      fallback
    );
    assert.deepEqual(
      snapshotProcessTable({ platform: 'linux', procRoot: root, ps: () => '\n' }),
      fallback
    );
    assert.deepEqual(
      snapshotProcessTable({
        platform: 'darwin',
        procRoot: root,
        ps: () => {
          throw new Error('ps unavailable');
        },
      }),
      []
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('snapshotProcessTable sees this process under a real ps', () => {
  const rows = snapshotProcessTable();

  assert.ok(rows.length > 1);
  assert.ok(rows.some(row => row.pid === process.pid));
});

test('the current test process is a non-shell descendant of its own parent', () => {
  const rows = snapshotProcessTable();
  const self = rows.find(row => row.pid === process.pid);
  assert.ok(self);

  assert.equal(hasNonShellDescendant(rows, self.ppid), true);
});
