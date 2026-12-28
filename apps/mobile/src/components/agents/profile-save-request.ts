import { type SaveContent } from '@/components/agents/lost-save-recovery';
import { type SaveProfileSubmission } from '@/components/agents/save-profile-sheet';
import { type VariableEdit } from '@/components/profiles/profile-variables-model';

/** The vars, commands and default flag one save carries, beside its name. */
export type SaveProfileDraft = Readonly<{
  vars: readonly VariableEdit[];
  commands: readonly string[];
  submission: SaveProfileSubmission;
  name: string;
}>;

/** One `Save as profile` request, with its create input and recovery content normalized once. */
export function profileSaveRequest(draft: SaveProfileDraft) {
  const { vars, commands, submission, name } = draft;
  const normalizedVars = vars.map(({ key, value, isSecret }) => ({ key, value, isSecret }));
  const normalizedCommands = [...commands];
  const description = submission.description === '' ? undefined : submission.description;
  const setAsDefault = submission.setAsDefault;
  const content: SaveContent = {
    vars: normalizedVars,
    commands: normalizedCommands,
    setAsDefault,
    description,
  };
  return {
    content,
    createInput: {
      name,
      description,
      ...(normalizedVars.length > 0 ? { vars: normalizedVars } : {}),
      ...(normalizedCommands.length > 0 ? { commands: normalizedCommands } : {}),
      ...(setAsDefault ? { setAsDefault: true } : {}),
    },
  };
}
