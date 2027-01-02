/** The one native target product type that is the app itself (`TargetType.APPLICATION`). */
const APPLICATION_PRODUCT_TYPE = 'com.apple.product-type.application';

/** The xcodeproj quotes values it wrote; compare them unquoted. */
const unquote = value => String(value ?? '').replaceAll('"', '');

/**
 * The uuid of the app target — the native target that builds an application,
 * not the widget extension or any other target the plugins add.
 */
function findApplicationTargetUuid(project) {
  const targets = project.pbxNativeTargetSection();
  return Object.keys(targets).find(
    key =>
      !key.endsWith('_comment') && unquote(targets[key].productType) === APPLICATION_PRODUCT_TYPE
  );
}

module.exports = { APPLICATION_PRODUCT_TYPE, findApplicationTargetUuid, unquote };
