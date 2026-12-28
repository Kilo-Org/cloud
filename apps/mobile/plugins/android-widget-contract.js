/**
 * Single source of truth for the Android widget name and the resource names
 * derived from it.
 *
 * `src/glanceable-android/widget-config.json` names the widget. Expo config,
 * prebuild plugins, and runtime code all derive from the helpers here so a
 * widget rename cannot leave the receiver label or provider filename behind.
 *
 * Pure CommonJS with no `fs` or `expo` imports on purpose: the Metro runtime
 * imports this module too, so it must only pull in the JSON config.
 */
const widgetConfig = require('../src/glanceable-android/widget-config.json');

const ANDROID_WIDGET_NAME = widgetConfig?.widgets?.[0]?.name;
if (typeof ANDROID_WIDGET_NAME !== 'string' || ANDROID_WIDGET_NAME.length === 0) {
  throw new Error('android-widget-contract: widget-config.json must define widgets[0].name');
}

/** The library derives string resource names from the widget name, lowercased. */
function widgetStringResourceName(widgetName, suffix) {
  return `widget_${String(widgetName).toLowerCase()}_${suffix}`;
}

/** The `@string/…` reference the receiver label points at. */
function widgetStringResourceRef(widgetName, suffix) {
  return `@string/${widgetStringResourceName(widgetName, suffix)}`;
}

/** The generated provider XML filename the keyguard category mod rewrites. */
function widgetProviderXmlName(widgetName) {
  return `widgetprovider_${String(widgetName).toLowerCase()}.xml`;
}

module.exports = {
  ANDROID_WIDGET_NAME,
  widgetStringResourceName,
  widgetStringResourceRef,
  widgetProviderXmlName,
};
