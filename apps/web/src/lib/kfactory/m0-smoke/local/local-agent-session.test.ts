import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  createBoundedOutputSpool,
  listFilesRecursive,
  parseAgentScopes,
} from './local-agent-session';

describe('listFilesRecursive', () => {
  it('returns an empty list for a missing directory and propagates non-ENOENT errors', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'kfactory-agent-files-'));
    const filePath = path.join(dir, 'plain-file');
    writeFileSync(filePath, 'content');
    try {
      expect(listFilesRecursive(path.join(dir, 'missing'))).toEqual([]);
      let caught: unknown;
      try {
        listFilesRecursive(filePath);
      } catch (error) {
        caught = error;
      }
      expect((caught as NodeJS.ErrnoException | undefined)?.code).toBe('ENOTDIR');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('parseAgentScopes', () => {
  it('defaults to both scopes and accepts comma-separated scope names', () => {
    expect(parseAgentScopes(undefined)).toEqual(['personal', 'x']);
    expect(parseAgentScopes('personal')).toEqual(['personal']);
    expect(parseAgentScopes('x')).toEqual(['x']);
    expect(parseAgentScopes(' personal, x,personal ')).toEqual(['personal', 'x']);
  });

  it.each(['', 'personal|x', 'personal,unknown', 'personal,'])(
    'rejects invalid scope list %j',
    value => {
      expect(() => parseAgentScopes(value)).toThrow(/KFACTORY_M0_AGENT_SCOPES/);
    }
  );
});

describe('createBoundedOutputSpool', () => {
  it('redacts tokens split across chunks, bounds the tail and retains the full log', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'kfactory-agent-spool-'));
    const logPath = path.join(dir, 'agent.log');
    const token = 'secret-token-value';
    try {
      const spool = createBoundedOutputSpool({
        logPath,
        token,
        sessionRoot: '/tmp/kfactory-m0-local-session',
        workspace: '/tmp/kfactory-m0-local-session/workspace',
        maxTailChars: 30,
      });
      const live =
        spool.push('hello secret-') +
        spool.push('token-value world ') +
        spool.push('x'.repeat(120)) +
        spool.push(' tail secret-token-');
      const finalLive = spool.finish();
      expect(live + finalLive).not.toContain(token);
      expect(live + finalLive).toContain('[redacted-token]');
      expect(spool.tail().length).toBeLessThanOrEqual(30);
      const log = readFileSync(logPath, 'utf8');
      expect(log).not.toContain(token);
      expect(log).toContain('hello [redacted-token] world ');
      expect(log.length).toBeGreaterThan(120);
      expect(spool.skillMentioned()).toBe(false);
      spool.push(' kfactory-planning');
      expect(spool.skillMentioned()).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('redacts border tokens ending at chunk boundaries without splitting them', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'kfactory-agent-spool-border-'));
    const logPath = path.join(dir, 'agent.log');
    const token = 'abca';
    try {
      const spool = createBoundedOutputSpool({
        logPath,
        token,
        sessionRoot: '/tmp/kfactory-m0-local-session',
        workspace: '/tmp/kfactory-m0-local-session/workspace',
      });
      const complete = spool.push('xxabca');
      const splitAcross = spool.push('yyabc') + spool.push('a tail');
      const finalLive = spool.finish();
      const all = complete + splitAcross + finalLive;
      expect(all).not.toContain(token);
      expect(all).toContain('[redacted-token]');
      const log = readFileSync(logPath, 'utf8');
      expect(log).not.toContain(token);
      expect(log).toContain('xx[redacted-token]');
      expect(log).toContain('yy[redacted-token] tail');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
