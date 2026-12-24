import path from 'node:path';
import * as cloudAgentRules from '../../src/shared/cloud-agent-rules.js';
import {
  closePinnedDescriptor,
  ensureTrustedChildDirectory,
  pinTrustedHome,
  writeTrustedFileAt,
  type TrustedOwner,
} from './control-plane/sandbox-files.js';

/** V1 discovers this directory; V2 receives it through configured instructions. */
export function cloudAgentRulesFilePath(home: string): string {
  const { CLOUD_AGENT_RULES_DIRECTORY_SEGMENTS: segments } = cloudAgentRules;
  return path.join(home, ...segments, cloudAgentRules.CLOUD_AGENT_RULES_FILENAME);
}

export async function writeCloudAgentRulesFile(
  home: string,
  input: cloudAgentRules.CloudAgentRulesInput,
  options: { allowedUid?: number; owner?: TrustedOwner } = {}
): Promise<void> {
  const allowedUid = options.allowedUid ?? options.owner?.uid;
  const ownership = {
    ...(allowedUid === undefined ? {} : { allowedUid }),
    ...(options.owner === undefined ? {} : { owner: options.owner }),
  };
  const homePin = pinTrustedHome(home, allowedUid === undefined ? {} : { allowedUid });
  let currentFd = homePin.fd;
  let currentPath = homePin.path;
  try {
    for (const segment of cloudAgentRules.CLOUD_AGENT_RULES_DIRECTORY_SEGMENTS) {
      const nextFd = ensureTrustedChildDirectory(currentFd, segment, {
        lexicalParent: currentPath,
        ...ownership,
      });
      if (currentFd !== homePin.fd) closePinnedDescriptor(currentFd);
      currentFd = nextFd;
      currentPath = path.join(currentPath, segment);
    }
    writeTrustedFileAt(
      currentFd,
      cloudAgentRules.CLOUD_AGENT_RULES_FILENAME,
      cloudAgentRules.buildCloudAgentRules(input),
      {
        createMode: 0o644,
        lexicalParent: currentPath,
        ...ownership,
      }
    );
  } finally {
    if (currentFd !== homePin.fd) closePinnedDescriptor(currentFd);
    closePinnedDescriptor(homePin.fd);
  }
}
