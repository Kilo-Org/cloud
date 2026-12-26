import { type ToolPart } from '@kilocode/cloud-agent-sdk';
import { z } from 'zod';

import { i18n } from '@/i18n';
import { cloudAgentFileLabel } from '@kilocode/app-shared/cloud-agent';
import { formatNumber } from '@/lib/format';
import { getToolFileAttachments, getToolImageAttachments } from './tool-card-attachments';
import { getDirectoryName, getFilename, truncateText } from './tool-card-utils';
import { TOOL_LABEL_KEYS } from './tool-label-keys';
import { listPatchFilePaths } from './tool-patch-model';
import { toolPartInput } from './tool-part-input';
import { countResultRows } from './tool-list-model';
import { suggestionToolMetadataSchema } from './suggestion-card-state';
import {
  agentNoticeDisplay,
  readToolBadge,
  searchToolDisplay,
  summaryToolDisplay,
  type ToolDisplay,
} from './tool-display-rows';

export type { ToolDisplay } from './tool-display-rows';

/** Zod's validation `.catch()` fallback, not a Promise catch. */
function tolerant<T>(schema: z.ZodType<T>, fallback: T): z.ZodType<T> {
  // oxlint-disable-next-line promise/prefer-await-to-then -- zod schema fallback, not a Promise
  return schema.catch(fallback);
}

const optionalString = tolerant(z.string().optional(), undefined);
const optionalNumber = tolerant(z.number().optional(), undefined);

/**
 * Tool input arrives as arbitrary, tool-defined JSON. Each field below is
 * independently tolerant: a wrong-typed or missing value falls back to
 * `undefined` rather than rejecting the whole payload.
 */
const toolInputSchema = z.object({
  filePath: optionalString,
  path: optionalString,
  offset: optionalNumber,
  limit: optionalNumber,
  command: optionalString,
  description: optionalString,
  pattern: optionalString,
  include: optionalString,
  patchText: optionalString,
  query: optionalString,
  url: optionalString,
  prompt: optionalString,
  suggest: optionalString,
});

/**
 * Pure row projection for a tool part. The strings and badge rules are copied
 * verbatim from the tool-card bodies so the fixed row renders exactly what the
 * cards render today.
 */
export function getToolDisplay(part: ToolPart, options?: { includeBadge?: boolean }): ToolDisplay {
  const status = part.state.status;
  const includeBadge = options?.includeBadge !== false;
  const fields = toolInputSchema.parse(toolPartInput(part));

  switch (part.tool) {
    case 'read': {
      const filePath = fields.filePath ?? '';
      const offset = fields.offset;
      const limit = fields.limit;

      const badge = includeBadge ? readToolBadge(offset, limit) : undefined;

      return {
        title: i18n.t(TOOL_LABEL_KEYS.read),
        subtitle: filePath
          ? getFilename(cloudAgentFileLabel(filePath))
          : i18n.t(TOOL_LABEL_KEYS.read),
        badge,
        translatable: filePath !== '',
      };
    }
    case 'edit': {
      const filePath = fields.filePath ?? '';
      return {
        title: i18n.t(TOOL_LABEL_KEYS.edit),
        subtitle: filePath
          ? getFilename(cloudAgentFileLabel(filePath))
          : i18n.t(TOOL_LABEL_KEYS.edit),
        translatable: filePath !== '',
      };
    }
    case 'write': {
      const filePath = fields.filePath ?? '';
      return {
        title: i18n.t(TOOL_LABEL_KEYS.write),
        subtitle: filePath
          ? getFilename(cloudAgentFileLabel(filePath))
          : i18n.t(TOOL_LABEL_KEYS.write),
        translatable: filePath !== '',
      };
    }
    case 'bash': {
      const command = fields.command ?? '';
      const description = fields.description;
      const subtitle =
        description ?? (command ? truncateText(command, 60) : i18n.t(TOOL_LABEL_KEYS.bash));
      return {
        title: i18n.t(TOOL_LABEL_KEYS.bash),
        subtitle,
        translatable: description !== undefined || command !== '',
      };
    }
    case 'glob': {
      const pattern = fields.pattern ?? '';
      const output = includeBadge && status === 'completed' ? part.state.output : undefined;
      const matchCount = output ? countResultRows(output, 'glob') : undefined;
      // i18n-dup-ok: 'agentChat.toolCard.filesBadge_other' is this counted message's plural other category — the bare key carries that copy by i18next convention, and every catalog inflects the family by its own count rules.
      const badge =
        matchCount !== undefined && matchCount > 0
          ? i18n.t('agentChat.toolCard.filesBadge', {
              count: matchCount,
              displayCount: formatNumber(matchCount, i18n.language),
            })
          : undefined;
      return {
        title: i18n.t(TOOL_LABEL_KEYS.glob),
        subtitle: pattern || i18n.t(TOOL_LABEL_KEYS.glob),
        badge,
        translatable: pattern !== '',
      };
    }
    case 'grep': {
      const pattern = fields.pattern ?? '';
      const include = fields.include;
      let subtitle = pattern || i18n.t(TOOL_LABEL_KEYS.grep);
      if (include) {
        subtitle += ` (${include})`;
      }
      const output = includeBadge && status === 'completed' ? part.state.output : undefined;
      const matchCount = output ? countResultRows(output, 'grep') : undefined;
      // i18n-dup-ok: 'agentChat.toolCard.matchesBadge_other' is this counted message's plural other category — the bare key carries that copy by i18next convention, and every catalog inflects the family by its own count rules.
      const badge =
        matchCount !== undefined && matchCount > 0
          ? i18n.t('agentChat.toolCard.matchesBadge', {
              count: matchCount,
              displayCount: formatNumber(matchCount, i18n.language),
            })
          : undefined;
      return {
        title: i18n.t(TOOL_LABEL_KEYS.grep),
        subtitle,
        badge,
        translatable: pattern !== '',
      };
    }
    case 'list': {
      const filePath = fields.filePath;
      const path = fields.path;
      const resolvedPath = filePath ?? path ?? '';
      return {
        title: i18n.t(TOOL_LABEL_KEYS.list),
        subtitle: resolvedPath
          ? getDirectoryName(cloudAgentFileLabel(resolvedPath))
          : i18n.t(TOOL_LABEL_KEYS.list),
        translatable: resolvedPath !== '',
      };
    }
    case 'send_file': {
      // The attachment names the file once the delivery completes; until then
      // the input path is the only name the call carries.
      const attachmentName = getToolFileAttachments(part)[0]?.filename ?? '';
      const path = fields.filePath ?? fields.path;
      const pathName = path ? getFilename(cloudAgentFileLabel(path)) : '';
      // eslint-disable-next-line @typescript-eslint/prefer-nullish-coalescing -- an empty attachment name must fall through to the input path; ?? would keep the blank
      const name = attachmentName || pathName;
      const subtitle = name === '' ? undefined : name;
      // Only a finished call reports the outcome. A call that is still running,
      // or that failed, carries the tool's own action label, like the read,
      // edit and write rows, so it never claims a delivery that did not happen.
      if (status !== 'completed') {
        return {
          title: i18n.t('agentChat.toolCard.toolSendFileAction'),
          subtitle,
          translatable: name !== '',
        };
      }
      return {
        title: i18n.t('agentChat.toolCard.toolSendFile'),
        subtitle,
        translatable: name !== '',
        // The sheet body's file chip already names the file, so the header
        // shows this label alone rather than repeating the name below it.
        headerTitleOnly: true,
      };
    }
    case 'patch':
    case 'apply_patch': {
      const patchText = fields.patchText ?? '';
      const files = patchText ? listPatchFilePaths(patchText) : [];
      let subtitle = i18n.t(TOOL_LABEL_KEYS.patch);
      if (files.length === 1) {
        subtitle = getFilename(cloudAgentFileLabel(files[0] ?? ''));
      } else if (files.length > 1) {
        subtitle = i18n.t('agentChat.toolCard.filesBadge', {
          count: files.length,
          displayCount: formatNumber(files.length, i18n.language),
        });
      }
      return {
        title: i18n.t(TOOL_LABEL_KEYS.patch),
        subtitle,
        translatable: files.length === 1,
      };
    }
    case 'websearch': {
      return searchToolDisplay('websearch', fields);
    }
    case 'codesearch': {
      return searchToolDisplay('codesearch', fields);
    }
    case 'webfetch': {
      return searchToolDisplay('webfetch', fields);
    }
    case 'todoread': {
      return {
        title: i18n.t(TOOL_LABEL_KEYS.todoread),
        subtitle: i18n.t('agentChat.toolCard.readTodos'),
        translatable: false,
      };
    }
    case 'todowrite': {
      return {
        title: i18n.t(TOOL_LABEL_KEYS.todowrite),
        subtitle: i18n.t('agentChat.toolCard.updateTodos'),
        translatable: false,
      };
    }
    case 'task': {
      const description = fields.description;
      const prompt = fields.prompt;
      const subtitle =
        description ?? (prompt ? truncateText(prompt, 60) : i18n.t(TOOL_LABEL_KEYS.task));
      return {
        title: i18n.t(TOOL_LABEL_KEYS.task),
        subtitle,
        translatable: description !== undefined || Boolean(prompt),
      };
    }
    case 'suggest': {
      const metadata =
        status === 'completed' ? suggestionToolMetadataSchema.safeParse(part.state.metadata) : null;
      const dismissed = metadata?.success && metadata.data.dismissed;
      const title = i18n.t('agentChat.suggestion.title');
      let subtitle = fields.suggest?.trim() ?? title;
      const suggestionText = subtitle;
      if (status === 'error' || dismissed) {
        subtitle = i18n.t('agentChat.suggestion.dismissed');
      } else if (subtitle === '') {
        subtitle = title;
      }
      return {
        title,
        subtitle,
        translatable:
          status !== 'error' && !dismissed && suggestionText !== '' && suggestionText !== title,
      };
    }
    case 'browser_open': {
      return summaryToolDisplay(part, i18n.t(TOOL_LABEL_KEYS.browser_open));
    }
    case 'notebook_read':
    case 'notebook_edit':
    case 'notebook_execute': {
      return summaryToolDisplay(part, i18n.t(TOOL_LABEL_KEYS.notebook_read));
    }
    case 'board_read':
    case 'board_post': {
      return summaryToolDisplay(part, i18n.t(TOOL_LABEL_KEYS.board_read));
    }
    case 'lsp': {
      return summaryToolDisplay(part, i18n.t(TOOL_LABEL_KEYS.lsp));
    }
    case 'recall': {
      return summaryToolDisplay(part, i18n.t(TOOL_LABEL_KEYS.recall));
    }
    case 'repo_clone': {
      return summaryToolDisplay(part, i18n.t(TOOL_LABEL_KEYS.repo_clone));
    }
    case 'repo_overview': {
      return summaryToolDisplay(part, i18n.t(TOOL_LABEL_KEYS.repo_overview));
    }
    case 'semantic_search': {
      return summaryToolDisplay(part, i18n.t(TOOL_LABEL_KEYS.semantic_search));
    }
    case 'skill': {
      return summaryToolDisplay(part, i18n.t(TOOL_LABEL_KEYS.skill));
    }
    case 'question': {
      return summaryToolDisplay(part, i18n.t(TOOL_LABEL_KEYS.question));
    }
    case 'agent_notice': {
      return agentNoticeDisplay(part);
    }
    default: {
      return summaryToolDisplay(part, part.tool);
    }
  }
}

export function toolPartHasDetails(part: ToolPart): boolean {
  if (Object.keys(toolPartInput(part)).length > 0) {
    return true;
  }
  // Truthiness, not `length`: a part from the wire can miss either field.
  if (part.state.status === 'completed' && Boolean(part.state.output)) {
    return true;
  }
  if (part.state.status === 'error' && Boolean(part.state.error)) {
    return true;
  }
  return getToolImageAttachments(part).length + getToolFileAttachments(part).length > 0;
}
