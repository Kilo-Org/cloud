import type { SlashCommand } from '@/lib/cloud-agent/slash-commands';

type SubmissionAttachment = {
  id: string;
  status: string;
  r2Key?: string;
};

export function isSubmittableAttachment<T extends { status: string; r2Key?: string }>(
  attachment: T
): attachment is T & { status: 'complete'; r2Key: string } {
  return attachment.status === 'complete' && Boolean(attachment.r2Key);
}

export function acceptedSubmissionAttachmentIdsToRemove(
  submittedAttachments: SubmissionAttachment[],
  accepted: boolean
): string[] {
  if (!accepted) return [];

  return submittedAttachments.filter(isSubmittableAttachment).map(attachment => attachment.id);
}

export type ParsedSlashCommand = {
  command: string;
  args: string;
};

export function parseSlashCommand(
  message: string,
  slashCommands: readonly Pick<SlashCommand, 'trigger'>[]
): ParsedSlashCommand | null {
  const slashMatch = /^\s*\/([\w.-]+)(?:\s+([\s\S]*))?\s*$/.exec(message.trim());
  if (!slashMatch) return null;

  const [, command, rawArgs] = slashMatch;
  if (!slashCommands.some(entry => entry.trigger === command)) return null;

  return { command, args: rawArgs?.trim() ?? '' };
}

export function getChatInputPresentationCommands(
  slashCommands: SlashCommand[],
  hasWorktreeAction: boolean
): SlashCommand[] {
  if (!hasWorktreeAction || slashCommands.some(command => command.trigger === 'new')) {
    return slashCommands;
  }

  return [
    ...slashCommands,
    {
      trigger: 'new',
      label: 'New chat',
      description: 'Start a new chat in this worktree',
      expansion: '',
    },
  ];
}

export function isWorktreeNewChatCommand(message: string, hasWorktreeAction: boolean): boolean {
  return hasWorktreeAction && message.trim() === '/new';
}

export function shouldRejectAttachedSlashCommand(
  message: string,
  slashCommands: Pick<SlashCommand, 'trigger'>[],
  hasAttachments: boolean,
  isWorktreeChatCommand = false
): boolean {
  if (!hasAttachments) return false;
  if (isWorktreeChatCommand) return true;

  return parseSlashCommand(message, slashCommands) !== null;
}
