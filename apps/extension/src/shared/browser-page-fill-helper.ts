/**
 * Builds the in-page fillElement helper embedded by both scripting browser
 * tools and workflow page helpers. Plain ES5-compatible code: it is embedded
 * into injected script text, so it cannot reference module scope and must not
 * use template literals or optional chaining. The caller supplies its own
 * non-fillable error hint so each surface keeps its existing wording.
 */
export const buildFillElementPageHelper = (unfillableMessage: string): string => `
const fillElement = (el, value) => {
  const normalize = (input) => (input === undefined || input === null ? '' : String(input)).replace(/\\s+/gu, ' ').trim().toLowerCase();
  if (el instanceof HTMLSelectElement) {
    const option = Array.from(el.options).find(
      (candidate) => normalize(candidate.value) === normalize(value) || normalize(candidate.textContent) === normalize(value)
    );
    if (option === undefined) {
      const labels = Array.from(el.options).slice(0, 20).map((candidate) => (candidate.textContent || '').trim()).filter(Boolean);
      throw new Error('No option matches "' + value + '". Options: ' + labels.join(', ').slice(0, 300));
    }
    el.value = option.value;
  } else if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
    const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    const descriptor = Object.getOwnPropertyDescriptor(proto, 'value');
    if (descriptor !== undefined && descriptor.set !== undefined) {
      descriptor.set.call(el, value);
    } else {
      el.value = value;
    }
  } else if (el.isContentEditable === true) {
    el.textContent = value;
  } else {
    throw new Error(${JSON.stringify(unfillableMessage)});
  }
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
};
`;
