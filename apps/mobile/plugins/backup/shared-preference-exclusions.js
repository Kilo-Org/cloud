/**
 * Shared-preference files excluded from Android Auto Backup and device transfer.
 *
 * This is the single source of truth for both the API 30 full-backup rules and
 * the API 31+ data-extraction rules (cloud-backup and device-transfer).
 */
const SHARED_PREFERENCE_EXCLUSIONS = [
  'SecureStore.xml',
  'SecureStore.xml.bak',
  'home-widget-refresh.xml',
  'home-widget-refresh.xml.bak',
  'kilo-system-search.xml',
  'kilo-system-search.xml.bak',
  'appsflyer-data.xml',
  'appsflyer-data.xml.bak',
  'appsflyer-purchase-data.xml',
  'appsflyer-purchase-data.xml.bak',
];

function renderSharedPreferenceRules(indent = '  ') {
  return [
    `${indent}<include domain="sharedpref" path="."/>`,
    ...SHARED_PREFERENCE_EXCLUSIONS.map(
      path => `${indent}<exclude domain="sharedpref" path="${path}"/>`
    ),
  ].join('\n');
}

function renderBackupRulesXml() {
  return [
    '<?xml version="1.0" encoding="utf-8"?>',
    '<full-backup-content>',
    renderSharedPreferenceRules('  '),
    '</full-backup-content>',
    '',
  ].join('\n');
}

function renderDataExtractionRulesXml() {
  return [
    '<?xml version="1.0" encoding="utf-8"?>',
    '<data-extraction-rules>',
    '  <cloud-backup>',
    renderSharedPreferenceRules('    '),
    '  </cloud-backup>',
    '  <device-transfer>',
    renderSharedPreferenceRules('    '),
    '  </device-transfer>',
    '</data-extraction-rules>',
    '',
  ].join('\n');
}

module.exports = {
  SHARED_PREFERENCE_EXCLUSIONS,
  renderBackupRulesXml,
  renderDataExtractionRulesXml,
};
