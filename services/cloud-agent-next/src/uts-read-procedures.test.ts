import { describe, expect, it } from 'vitest';
import {
  KILO_API_READ_PATHS,
  KILO_API_READ_PROCEDURES,
  KILO_API_READ_PROCEDURE_NAMES,
} from './uts-read-procedures.js';

const EXPECTED_NAMES = [
  'getSession',
  'getPreparationAttempts',
  'getSandboxStatus',
  'getWorktreeChanges',
  'getWorktreeFile',
  'listPreviewServices',
  'getWorkspaceSnapshotRecovery',
  'listWorkspaceArtifacts',
  'getWorkspaceArtifactDownloadUrl',
];

describe('uts read procedures', () => {
  it('allows the exact forwarded session read procedure set', () => {
    expect([...KILO_API_READ_PROCEDURE_NAMES]).toEqual(EXPECTED_NAMES);
    expect(KILO_API_READ_PROCEDURES.size).toBe(EXPECTED_NAMES.length);
    for (const name of EXPECTED_NAMES) expect(KILO_API_READ_PROCEDURES.has(name)).toBe(true);
  });

  it('derives every /trpc/ path from the procedure names', () => {
    expect(KILO_API_READ_PATHS).toEqual(new Set(EXPECTED_NAMES.map(name => `/trpc/${name}`)));
    for (const path of KILO_API_READ_PATHS) {
      expect(KILO_API_READ_PROCEDURES.has(path.slice('/trpc/'.length))).toBe(true);
    }
  });

  it('rejects unknown and prototype keys', () => {
    for (const key of ['unknownProcedure', 'toString', 'constructor', '__proto__']) {
      expect(KILO_API_READ_PROCEDURES.has(key)).toBe(false);
      expect(KILO_API_READ_PATHS.has(key)).toBe(false);
      expect(KILO_API_READ_PATHS.has(`/trpc/${key}`)).toBe(false);
    }
  });
});
