/** The activity theme every Android style prebuild mod writes to. */
const APP_THEME_NAME = 'AppTheme';
/** The window surface attribute Android falls back to before content draws. */
const WINDOW_BACKGROUND_ITEM = 'android:windowBackground';

/**
 * Returns the activity theme from a styles.xml style list, failing the prebuild
 * with the owning plugin's name when it is absent so an upstream theme rename
 * cannot silently drop the plugin's fix.
 */
function requireAppTheme(styles, pluginName) {
  const appTheme = styles.find(style => style.$?.name === APP_THEME_NAME);
  if (!appTheme) {
    throw new Error(
      `[${pluginName}] Android styles.xml is missing the required ${APP_THEME_NAME} style`
    );
  }
  return appTheme;
}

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

module.exports = {
  setStyleItem,
  APP_THEME_NAME,
  WINDOW_BACKGROUND_ITEM,
  requireAppTheme,
};
