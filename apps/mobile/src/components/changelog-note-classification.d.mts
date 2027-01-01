export type ChangelogNoteKind = 'new' | 'fix';

export type ChangelogReaderNote = Readonly<{
  kind: ChangelogNoteKind;
  subject: string;
  scope: string | undefined;
}>;

export type ChangelogNoteClassifier = Readonly<{
  isNoChangeMarker(text: string): boolean;
  withoutPullRequest(subject: string): string;
  areaOfScope(scope: string | undefined): string | null;
  orderedAreas(seen: Iterable<string>): string[];
  areasOfLine(line: string): string[];
  classifyBullet(
    subject: string,
    options?: Readonly<{ dropLegacyMarkers?: boolean }>
  ): ChangelogReaderNote | null;
}>;

export function createChangelogNoteClassifier(areas: unknown): ChangelogNoteClassifier;
