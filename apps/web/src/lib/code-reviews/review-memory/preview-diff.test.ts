import { buildReviewGuidanceDiff, matchReviewGuidanceLineEndings } from './preview-diff';

describe('buildReviewGuidanceDiff', () => {
  it('marks every line of a new file as added', () => {
    const diff = buildReviewGuidanceDiff(null, '# Guide\n- Rule');

    expect(diff).toEqual({
      lines: [
        { type: 'add', text: '# Guide' },
        { type: 'add', text: '- Rule' },
      ],
      added: 2,
      removed: 0,
    });
  });

  it('keeps common lines as context and marks a changed line', () => {
    const diff = buildReviewGuidanceDiff(
      '# Guide\n- Old rule\n## Notes',
      '# Guide\n- New rule\n## Notes'
    );

    expect(diff).toEqual({
      lines: [
        { type: 'context', text: '# Guide' },
        { type: 'remove', text: '- Old rule' },
        { type: 'add', text: '- New rule' },
        { type: 'context', text: '## Notes' },
      ],
      added: 1,
      removed: 1,
    });
  });

  it('reports no changes when the texts match', () => {
    const diff = buildReviewGuidanceDiff('# Guide\n- Rule', '# Guide\n- Rule');

    expect(diff).toEqual({
      lines: [
        { type: 'context', text: '# Guide' },
        { type: 'context', text: '- Rule' },
      ],
      added: 0,
      removed: 0,
    });
  });

  it('handles two separated edits', () => {
    const diff = buildReviewGuidanceDiff('a\nb\nc\nd\ne', 'a\nB\nc\nd\nE');

    expect(diff.added).toBe(2);
    expect(diff.removed).toBe(2);
    expect(diff.lines).toEqual([
      { type: 'context', text: 'a' },
      { type: 'remove', text: 'b' },
      { type: 'add', text: 'B' },
      { type: 'context', text: 'c' },
      { type: 'context', text: 'd' },
      { type: 'remove', text: 'e' },
      { type: 'add', text: 'E' },
    ]);
  });
});

describe('matchReviewGuidanceLineEndings', () => {
  it('matches CRLF existing files and normalizes LF content to CRLF', () => {
    expect(
      matchReviewGuidanceLineEndings('# Guide\n- New rule\n', '# Guide\r\n- Old rule\r\n')
    ).toBe('# Guide\r\n- New rule\r\n');
  });

  it('matches LF existing files and normalizes CRLF content to LF', () => {
    expect(
      matchReviewGuidanceLineEndings('# Guide\r\n- New rule\r\n', '# Guide\n- Old rule\n')
    ).toBe('# Guide\n- New rule\n');
  });

  it('uses the first line terminator for mixed-ending existing files', () => {
    expect(
      matchReviewGuidanceLineEndings('# Guide\n- New rule\n', '# Old\n- line\r\n- tail\n')
    ).toBe('# Guide\n- New rule\n');
  });

  it('leaves new files unchanged and preserves lone CR style', () => {
    expect(matchReviewGuidanceLineEndings('# Guide\r\n', null)).toBe('# Guide\r\n');
    expect(matchReviewGuidanceLineEndings('# Guide\n- Rule', '# Old\r- Rule')).toBe(
      '# Guide\r- Rule'
    );
  });
});
