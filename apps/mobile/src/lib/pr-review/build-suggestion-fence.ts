// Pure helper for the PR review comment composer: builds a
// ```suggestion fenced block from the selected right-side text.
//
// The fence content must match the displayed lines EXACTLY — no
// added or removed indentation — otherwise GitHub will apply the
// wrong replacement. Text that holds a fence line of its own would end
// the block early and turn the rest into live Markdown, so the block is
// fenced one backtick longer than any run inside it.

/** The length of the longest backtick run in `text`. */
function longestFence(text: string): number {
  let longest = 0;
  for (const [run] of text.matchAll(/`+/gu)) {
    longest = Math.max(longest, run.length);
  }
  return longest;
}

export function buildSuggestionFence(selectedText: string): string | null {
  if (selectedText.length === 0) {
    return null;
  }
  const lines = selectedText.split('\n');
  const fence = '`'.repeat(Math.max(3, longestFence(selectedText) + 1));
  return [`${fence}suggestion`, ...lines, fence].join('\n');
}
