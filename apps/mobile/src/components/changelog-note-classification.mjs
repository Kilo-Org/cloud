/**
 * Shared, dependency-free classification for the changelog reader-facing notes.
 * Both the bundled screen (`changelog-sections.ts`) and the release composer
 * (`scripts/kilo-app-release-notes.mjs`) apply the same commit-subject policy
 * from `changelog-areas.json`.
 */

const CONVENTIONAL_PREFIX = /^([a-z][a-z-]*)(?:\(([^)]*)\))?!?:\s+(.+)$/;
const SLASHED_TYPE = /^[a-z][a-z-]*\//;
const PULL_REQUEST_LINK = /\s*\(\[#\d+\]\([^)]*\)\)$/;
const BARE_PULL_REQUEST = /\s*\(#\d+\)$/;
const AREAS_LINE = /^areas:\s*(.*)$/;
const FEATURE_TYPES = { feat: true };

/**
 * @typedef {{
 *   internalTypes: string[];
 *   noChangeNotes: string[];
 *   unreadableSubjects: string[];
 *   unseenWorkPatterns: string[];
 *   newGroup: {
 *     dropScopes: string[];
 *     dropSubjectPatterns: string[];
 *     changePrefixes: string[];
 *   };
 *   scopeToArea: Record<string, string | undefined>;
 *   areas: Record<string, unknown>;
 * }} ChangelogAreas
 */

/**
 * Builds the classification helpers over a parsed `changelog-areas.json`.
 * @param {ChangelogAreas} areas
 */
export function createChangelogNoteClassifier(areas) {
  const INTERNAL_TYPES = new Set(areas.internalTypes);
  const NO_CHANGE_NOTES = new Set(areas.noChangeNotes);
  const UNREADABLE_NOTES = new Set(areas.unreadableSubjects);
  const UNSEEN_WORK = areas.unseenWorkPatterns.map(pattern => new RegExp(pattern, 'i'));
  const DROP_SCOPES = new Set(
    areas.newGroup.dropScopes.map(scope => scope.toLocaleLowerCase('en'))
  );
  const DROP_SUBJECT_PATTERNS = areas.newGroup.dropSubjectPatterns.map(
    pattern => new RegExp(pattern, 'i')
  );
  const CHANGE_PREFIX = new RegExp(`^(?:${areas.newGroup.changePrefixes.join('|')})\\b`, 'i');

  /**
   * The subject without the trailing pull request reference.
   * @param {string} subject
   * @returns {string}
   */
  function withoutPullRequest(subject) {
    const link = PULL_REQUEST_LINK.exec(subject);
    const withoutLink = link ? subject.slice(0, link.index) : subject;
    const bare = BARE_PULL_REQUEST.exec(withoutLink);
    return (bare ? withoutLink.slice(0, bare.index) : withoutLink).trim();
  }

  /**
   * True for the markers a build with nothing to show writes instead of notes.
   * @param {string} text
   * @returns {boolean}
   */
  function isNoChangeMarker(text) {
    return NO_CHANGE_NOTES.has(text);
  }

  /**
   * The area a commit scope names, or null when the map has no entry for it.
   * @param {string | undefined} scope
   * @returns {string | null}
   */
  function areaOfScope(scope) {
    if (scope === undefined) {
      return null;
    }
    const key = scope.trim().toLocaleLowerCase('en');
    return areas.scopeToArea[key] ?? null;
  }

  /**
   * The areas a list of area keys names, in the map's own order.
   * @param {Iterable<string>} seen
   * @returns {string[]}
   */
  function orderedAreas(seen) {
    const present = new Set(seen);
    return Object.keys(areas.areas).filter(area => present.has(area));
  }

  /**
   * The areas a generated `areas:` line names, ignoring unknown tags.
   * @param {string} line
   * @returns {string[]}
   */
  function areasOfLine(line) {
    const match = AREAS_LINE.exec(line.trim());
    if (match === null) {
      return [];
    }
    const known = new Set(Object.keys(areas.areas));
    const tags = match[1]
      .split(',')
      .map(tag => tag.trim())
      .filter(tag => known.has(tag));
    return orderedAreas(tags);
  }

  /**
   * One bullet or commit subject as a reader note, or null when a reader cannot
   * see a change in it. `dropLegacyMarkers` adds the screen's filters for old
   * bullets that start with `(` or a slash-joined type.
   * @param {string} subject
   * @param {{ dropLegacyMarkers?: boolean }} [options]
   * @returns {{ kind: 'new' | 'fix'; subject: string; scope: string | undefined } | null}
   */
  function classifyBullet(subject, options = {}) {
    const line = subject.trim();
    if (
      NO_CHANGE_NOTES.has(line) ||
      (options.dropLegacyMarkers === true && (line.startsWith('(') || SLASHED_TYPE.test(line)))
    ) {
      return null;
    }
    const conventional = CONVENTIONAL_PREFIX.exec(line);
    const type = conventional?.[1];
    if (type !== undefined && INTERNAL_TYPES.has(type)) {
      return null;
    }
    const scope = conventional?.[2];
    if (scope !== undefined && DROP_SCOPES.has(scope.trim().toLocaleLowerCase('en'))) {
      return null;
    }
    const subjectText = withoutPullRequest(conventional?.[3] ?? line);
    if (
      subjectText === '' ||
      UNSEEN_WORK.some(pattern => pattern.test(subjectText)) ||
      DROP_SUBJECT_PATTERNS.some(pattern => pattern.test(subjectText))
    ) {
      return null;
    }
    if (UNREADABLE_NOTES.has(subjectText.toLocaleLowerCase('en'))) {
      return null;
    }
    const isFix =
      (type !== undefined && !Object.hasOwn(FEATURE_TYPES, type)) ||
      CHANGE_PREFIX.test(subjectText);
    return { kind: isFix ? 'fix' : 'new', subject: subjectText, scope };
  }

  return {
    isNoChangeMarker,
    withoutPullRequest,
    areaOfScope,
    orderedAreas,
    areasOfLine,
    classifyBullet,
  };
}
