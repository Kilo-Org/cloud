/**
 * The injected `fillElement` page helper shared by the scripting browser tools
 * and the workflow page script preamble. It uses the native value setter so
 * framework listeners observe writes, matches select options by normalized
 * value or text, supports contentEditable targets, and dispatches input/change
 * events after the write.
 */
export const BROWSER_PAGE_FILL_HELPER = `
const fillElement = (el, value, nonFillableHint) => {
  if (el instanceof HTMLSelectElement) {
    const normalize = (candidate) =>
      candidate ? String(candidate).replace(/\\s+/gu, ' ').trim().toLowerCase() : '';
    const wanted = normalize(value);
    const options = Array.from(el.options || []);
    const option = options.filter(
      (candidate) => normalize(candidate.value) === wanted || normalize(candidate.textContent) === wanted
    )[0];
    if (option === undefined || option === null) {
      const labels = options.slice(0, 20).map((candidate) => String(candidate.textContent || '').trim()).filter(Boolean);
      throw new Error('No option matches "' + value + '". Options: ' + labels.join(', ').slice(0, 300));
    }
    el.value = option.value;
  } else if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
    const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    const descriptor = Object.getOwnPropertyDescriptor(proto, 'value');
    if (descriptor !== undefined && descriptor.set !== undefined) { descriptor.set.call(el, value); }
    else { el.value = value; }
  } else if (el.isContentEditable) {
    el.textContent = value;
  } else {
    throw new Error('The matched element is not a fillable input. Target the inner input element, or ' + (nonFillableHint || 'use a click on it first.'));
  }
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
};
`;
