/**
 * The English suffix shown after a model name when the catalog entry carries a retirement date
 * (`' (retires Nov 20)'`), or `''` when there is no valid date. Shared by the web app and the
 * browser extension. The mobile app words the same fact in its own language from `retires_on`.
 */
export function retirementNoteSuffix(retiresOn: string | undefined): string {
  if (!retiresOn) return '';
  const date = new Date(retiresOn);
  if (!Number.isFinite(date.getTime())) return '';
  const suffix = date.toLocaleDateString('en-US', {
    month: 'short',
    day: 'numeric',
    timeZone: 'UTC',
  });
  return ' (retires ' + suffix + ')';
}

/** A catalog entry's name with the English retirement note, as the web and the extension show it. */
export function modelNameWithRetirement(model: {
  readonly name: string;
  readonly retires_on?: string | undefined;
}): string {
  return model.name + retirementNoteSuffix(model.retires_on);
}
