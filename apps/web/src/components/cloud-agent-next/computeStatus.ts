import { classifyToolActivity, type ToolActivityKey } from '@kilocode/cloud-agent-sdk';

import type { Part } from './types';

const toolActivityCopy: Record<ToolActivityKey, string> = {
  exploring: 'Exploring',
  'searching-codebase': 'Searching the codebase',
  'making-edits': 'Making edits',
  'running-commands': 'Running commands',
  'searching-web': 'Searching the web',
  'planning-next-steps': 'Planning next steps',
  'delegating-work': 'Delegating work',
  'asking-question': 'Asking a question',
  'loading-skill': 'Loading skill',
  'considering-next-steps': 'Considering next steps',
};

export function computeStatus(part: Part): string {
  if (part.type === 'tool') {
    return toolActivityCopy[classifyToolActivity(part.tool)];
  }
  if (part.type === 'reasoning') {
    return 'Thinking';
  }
  if (part.type === 'text') {
    return 'Writing response';
  }
  return 'Considering next steps';
}
