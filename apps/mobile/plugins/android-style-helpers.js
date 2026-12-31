/** The Android activity theme that app-level style overrides target. */
const APP_THEME_NAME = 'AppTheme';

/**
 * Updates an Android style item in place when one with the same `$name`
 * already exists, or appends a new item otherwise, so repeated prebuilds stay
 * idempotent.
 */
function setStyleItem(style, name, value) {
  style.item ??= [];
  const existing = style.item.find(item => item.$?.name === name);
  if (existing) {
    existing._ = value;
    return;
  }
  style.item.push({ $: { name }, _: value });
}

module.exports = { APP_THEME_NAME, setStyleItem };
