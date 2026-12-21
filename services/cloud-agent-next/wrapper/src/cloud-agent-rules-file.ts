import fs from 'node:fs/promises';
import path from 'node:path';
import * as cloudAgentRules from '../../src/shared/cloud-agent-rules.js';

/** V1 discovers this directory; V2 receives it through configured instructions. */
export function cloudAgentRulesFilePath(home: string): string {
  const { CLOUD_AGENT_RULES_DIRECTORY_SEGMENTS: segments } = cloudAgentRules;
  return path.join(home, ...segments, cloudAgentRules.CLOUD_AGENT_RULES_FILENAME);
}

export async function writeCloudAgentRulesFile(
  home: string,
  input: cloudAgentRules.CloudAgentRulesInput
): Promise<void> {
  const file = cloudAgentRulesFilePath(home);
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, cloudAgentRules.buildCloudAgentRules(input));
}
