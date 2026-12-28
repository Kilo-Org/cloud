import path from 'node:path';
import { z } from 'zod';
import * as cloudAgentRules from '../../src/shared/cloud-agent-rules.js';
import type { RuntimeInstructionInput } from '../../src/shared/runtime-profile.js';
import {
  closePinnedDescriptor,
  ensureTrustedChildDirectory,
  openTrustedFileAt,
  pinTrustedHome,
  readTrustedFileAt,
  unlinkTrustedFileAt,
  writeTrustedFileAt,
  type TrustedOwner,
} from './control-plane/sandbox-files.js';
import { logToFile } from './utils.js';

const [KILOCODE_DIR, RULES_DIR] = cloudAgentRules.CLOUD_AGENT_RULES_DIRECTORY_SEGMENTS;
const RESERVED_NAME = cloudAgentRules.CLOUD_AGENT_RULES_INSTRUCTION_NAME;

const profileRuleFileSchema = z
  .string()
  .regex(/^[a-z0-9][a-z0-9-]*\.md$/)
  .refine(filename => filename !== cloudAgentRules.CLOUD_AGENT_RULES_FILENAME);

async function readProfileRuleFiles(
  kilocodeFd: number,
  kilocodePath: string,
  allowedUid?: number
): Promise<string[]> {
  try {
    const manifest = readTrustedFileAt(kilocodeFd, 'profile-instructions.json', {
      lexicalParent: kilocodePath,
      ...(allowedUid === undefined ? {} : { allowedUid }),
    });
    if (manifest === null) return [];
    const entries = z.array(z.unknown()).parse(JSON.parse(manifest));
    const files: string[] = [];
    for (const entry of entries) {
      const result = profileRuleFileSchema.safeParse(entry);
      if (result.success) files.push(result.data);
      else logToFile('bootstrap ignored invalid profile instruction manifest entry');
    }
    return files;
  } catch (error) {
    if (error instanceof SyntaxError || error instanceof z.ZodError) {
      logToFile('bootstrap ignored invalid profile instruction manifest');
      return [];
    }
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return [];
    throw error;
  }
}

export async function writeRuntimeInstructions(
  home: string,
  instructions: readonly RuntimeInstructionInput[] | undefined,
  options: { replaceExisting?: boolean; trustedUid?: number; trustedOwner?: TrustedOwner } = {}
): Promise<void> {
  if (!instructions?.length && !options.replaceExisting) return;
  const owner = options.trustedOwner;
  const allowedUid = owner?.uid ?? options.trustedUid;
  const readOwnership = allowedUid === undefined ? {} : { allowedUid };
  const writeOwnership = {
    ...readOwnership,
    ...(owner === undefined ? {} : { owner }),
  };
  const homePin = pinTrustedHome(home, readOwnership);
  let kilocodeFd: number | null = null;
  let rulesFd: number | null = null;
  try {
    const kilocodePath = path.join(homePin.path, KILOCODE_DIR);
    kilocodeFd = ensureTrustedChildDirectory(homePin.fd, KILOCODE_DIR, {
      lexicalParent: homePin.path,
      ...writeOwnership,
    });
    const rulesDir = path.join(kilocodePath, RULES_DIR);
    rulesFd = ensureTrustedChildDirectory(kilocodeFd, RULES_DIR, {
      lexicalParent: kilocodePath,
      ...writeOwnership,
    });
    const previous = await readProfileRuleFiles(kilocodeFd, kilocodePath, allowedUid);
    const retained = new Set<string>();
    for (const instruction of instructions ?? []) {
      // Backstop for callers bypassing profile validation; never replace built-in rules.
      if (instruction.name === RESERVED_NAME || !/^[a-z0-9][a-z0-9-]*$/.test(instruction.name)) {
        logToFile(`bootstrap rejected unsafe instruction name=${JSON.stringify(instruction.name)}`);
        continue;
      }
      const filename = `${instruction.name}.md`;
      writeTrustedFileAt(rulesFd, filename, instruction.content, {
        createMode: 0o600,
        lexicalParent: rulesDir,
        ...writeOwnership,
      });
      retained.add(filename);
    }
    if (options.replaceExisting) {
      // HOME also contains setup/agent-created rules; only remove profile-owned files.
      for (const filename of previous) {
        if (retained.has(filename)) continue;
        let fd: number;
        try {
          fd = openTrustedFileAt(rulesFd, filename, {
            mode: 'read',
            lexicalParent: rulesDir,
            ...readOwnership,
          });
        } catch (error) {
          const code = error instanceof Error && 'code' in error ? error.code : undefined;
          if (code === 'ENOENT' || code === 'ELOOP' || code === 'EISDIR' || code === 'ENOTDIR') {
            logToFile(`bootstrap skipped non-file stale instruction name=${filename}`);
            continue;
          }
          throw error;
        }
        closePinnedDescriptor(fd);
        const removed = unlinkTrustedFileAt(rulesFd, filename, { lexicalParent: rulesDir });
        if (removed === 'missing') {
          logToFile(`bootstrap stale instruction already removed name=${filename}`);
        }
      }
    }
    writeTrustedFileAt(
      kilocodeFd,
      'profile-instructions.json',
      JSON.stringify(
        options.replaceExisting ? [...retained] : [...new Set([...previous, ...retained])]
      ),
      { createMode: 0o600, lexicalParent: kilocodePath, ...writeOwnership }
    );
  } finally {
    if (rulesFd !== null) closePinnedDescriptor(rulesFd);
    if (kilocodeFd !== null) closePinnedDescriptor(kilocodeFd);
    closePinnedDescriptor(homePin.fd);
  }
}
