const { setStyleItem } = require('./android-style-helpers');

/**
 * Canonical Android alert-dialog action button style.
 *
 * Both alert-dialog prebuild plugins share this definition so the emitted
 * style cannot drift with plugin order or a private edit to one copy.
 */
const BUTTON_STYLE_NAME = 'AppAlertDialogButton';
const BUTTON_STYLE_PARENT = 'Widget.AppCompat.Button.ButtonBar.AlertDialog';
const TEXT_ALL_CAPS_ITEM = 'android:textAllCaps';

/**
 * Creates the canonical button style or repairs an existing one so repeated
 * prebuilds and either plugin order produce the same style resource.
 */
function ensureAndroidAlertDialogButtonStyle(styles) {
  let style = styles.find(candidate => candidate.$?.name === BUTTON_STYLE_NAME);
  if (!style) {
    style = { $: { name: BUTTON_STYLE_NAME, parent: BUTTON_STYLE_PARENT }, item: [] };
    styles.push(style);
  } else {
    style.$ ??= { name: BUTTON_STYLE_NAME };
    style.$.parent = BUTTON_STYLE_PARENT;
  }
  setStyleItem(style, TEXT_ALL_CAPS_ITEM, 'false');
  return style;
}

module.exports = {
  ANDROID_ALERT_DIALOG_BUTTON_STYLE_NAME: BUTTON_STYLE_NAME,
  ensureAndroidAlertDialogButtonStyle,
};
