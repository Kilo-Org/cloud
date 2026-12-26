import { defineSetting, type SettingsSearchSource } from '@/lib/settings-search/definitions';
import { THEME_PREFERENCES, type ThemePreference } from '@/lib/theme-preference';

/**
 * Settings search index for the Preferences surfaces.
 *
 * Each screen renders the same named definition object its source publishes
 * through `Object.values`, so a row cannot be added (or removed) in the UI
 * without the index following, and the index cannot name a row the screen does
 * not render.
 */

/**
 * The rows above the Appearance control. Each group below is composed into the
 * hub object, so the screen renders every group row and the index publishes the
 * same values automatically; only the Appearance control needs its options in a
 * second source so they carry that section's breadcrumb.
 */
const PREFERENCES_HUB_TOP_SETTINGS = {
  general: defineSetting('general', 'preferences.general'),
  voiceInput: defineSetting('voice-input', 'preferences.voiceInput'),
  toolSummaryTranslation: defineSetting(
    'tool-summary-translation',
    'preferences.toolSummaryTranslation',
    'language'
  ),
  appearance: defineSetting('appearance', 'preferences.appearance', 'appearance'),
} as const;

const APPEARANCE_OPTION_COPY = {
  system: { settingId: 'appearance.system', label: 'preferences.appearanceSystem' },
  light: { settingId: 'appearance.light', label: 'preferences.appearanceLight' },
  dark: { settingId: 'appearance.dark', label: 'preferences.appearanceDark' },
} satisfies Record<ThemePreference, { settingId: string; label: string }>;

/**
 * The Appearance options in canonical order, paired with the search definitions
 * the hub renders and the index publishes.
 */
export const APPEARANCE_OPTIONS = THEME_PREFERENCES.map(value => {
  const copy = APPEARANCE_OPTION_COPY[value];
  return { value, setting: defineSetting(copy.settingId, copy.label) };
});

const APPEARANCE_OPTION_SETTINGS = Object.fromEntries(
  APPEARANCE_OPTIONS.map(option => [
    `appearance${option.value.charAt(0).toUpperCase()}${option.value.slice(1)}`,
    option.setting,
  ])
);

/** Every row below the Appearance section. */
const PREFERENCES_HUB_REST_SETTINGS = {
  account: defineSetting('account', 'preferences.account', 'language'),
  notifications: defineSetting('notifications', 'common.notifications', 'notifications'),
  notificationHistory: defineSetting(
    'notification-history',
    'notifications.history.title',
    'notifications'
  ),
  spendAlerts: defineSetting('spend-alerts', 'notifications.channel.spend', 'notifications'),
} as const;

/**
 * Every row on the Preferences hub, in screen order. `appearance` labels the
 * Appearance section; the rows below it sit under the screen's own account
 * heading, which is a grouping label rather than a setting.
 */
const PREFERENCES_HUB_SETTINGS = {
  ...PREFERENCES_HUB_TOP_SETTINGS,
  ...APPEARANCE_OPTION_SETTINGS,
  ...PREFERENCES_HUB_REST_SETTINGS,
} as const;

const GENERAL_SETTINGS = {
  appUnlock: defineSetting('general.app-unlock', 'preferences.biometricUnlock', 'appUnlock'),
  autoExpandThinking: defineSetting(
    'general.auto-expand-thinking',
    'preferences.autoExpandThinking'
  ),
  hideThinking: defineSetting('general.hide-thinking', 'preferences.hideThinking'),
  condenseToolCalls: defineSetting('general.condense-tool-calls', 'preferences.condenseToolCalls'),
  keepScreenOn: defineSetting('general.keep-screen-on', 'preferences.keepScreenOn'),
  prReviewAttribution: defineSetting(
    'general.pr-review-attribution',
    'preferences.prReviewAttribution'
  ),
  returnSendsMessage: defineSetting(
    'general.return-sends-message',
    'preferences.returnSendsMessage'
  ),
} as const;

const VOICE_INPUT_SETTINGS = {
  gatewayTranscription: defineSetting(
    'voice-input.gateway-transcription',
    'preferences.gatewayTranscription'
  ),
  transcriptionModel: defineSetting('voice-input.model', 'preferences.transcriptionModel'),
  language: defineSetting('voice-input.language', 'common.language', 'language'),
} as const;

const TOOL_SUMMARY_TRANSLATION_SETTINGS = {
  translateSummaries: defineSetting(
    'tool-summary-translation.enabled',
    'preferences.translateSummaries',
    'language'
  ),
  model: defineSetting('tool-summary-translation.model', 'common.model', 'language'),
} as const;

const ACCOUNT_SETTINGS = {
  profile: defineSetting('account.profile', 'profile.editProfile.title'),
  signInMethods: defineSetting('account.sign-in-methods', 'profile.signInMethods.title'),
  language: defineSetting('account.language', 'common.language', 'language'),
  trustedHosts: defineSetting('account.trusted-hosts', 'trustedHosts.title'),
  passkeys: defineSetting('account.passkeys', 'profile.passkeysTitle'),
  providerKeys: defineSetting('account.provider-keys', 'profile.providerKeys.title'),
  dataExport: defineSetting('account.data-export', 'profile.dataExport.title'),
  blockedPeople: defineSetting('account.blocked-people', 'profile.blockedPeople.title'),
  reportReceipts: defineSetting('account.report-receipts', 'profile.reportReceipts.title'),
  deviceSessions: defineSetting('account.device-sessions', 'common.deviceSessions'),
  browserSignOut: defineSetting('account.browser-sign-out', 'profile.signOutWeb.title', 'signOut'),
} as const;

/**
 * The hub renders one Appearance control whose three options are named rows,
 * so its source splits in screen order: the rows above the control, the
 * options under it, and the rows below. Each option carries the Appearance
 * breadcrumb — never the `theme` synonym, which stays on the group itself — so
 * a themed search yields one result while the option names still locate them.
 */
const PREFERENCES_HUB_TOP_SOURCE: SettingsSearchSource = {
  context: ['common.preferences'],
  path: '/(app)/(tabs)/(3_profile)/preferences',
  settings: Object.values(PREFERENCES_HUB_TOP_SETTINGS),
};

const APPEARANCE_OPTIONS_SOURCE: SettingsSearchSource = {
  context: ['common.preferences', 'preferences.appearance'],
  path: '/(app)/(tabs)/(3_profile)/preferences',
  settings: APPEARANCE_OPTIONS.map(option => option.setting),
};

const PREFERENCES_HUB_REST_SOURCE: SettingsSearchSource = {
  context: ['common.preferences'],
  path: '/(app)/(tabs)/(3_profile)/preferences',
  settings: Object.values(PREFERENCES_HUB_REST_SETTINGS),
};

const GENERAL_SOURCE: SettingsSearchSource = {
  context: ['common.preferences', 'preferences.general'],
  path: '/(app)/(tabs)/(3_profile)/general',
  settings: Object.values(GENERAL_SETTINGS),
};

const VOICE_INPUT_SOURCE: SettingsSearchSource = {
  context: ['common.preferences', 'preferences.voiceInput'],
  path: '/(app)/(tabs)/(3_profile)/voice-input',
  settings: Object.values(VOICE_INPUT_SETTINGS),
};

const TOOL_SUMMARY_TRANSLATION_SOURCE: SettingsSearchSource = {
  context: ['common.preferences', 'preferences.toolSummaryTranslation'],
  path: '/(app)/(tabs)/(3_profile)/tool-summary-translation',
  settings: Object.values(TOOL_SUMMARY_TRANSLATION_SETTINGS),
};

const ACCOUNT_SOURCE: SettingsSearchSource = {
  context: ['common.preferences', 'preferences.account'],
  path: '/(app)/(tabs)/(3_profile)/account',
  settings: Object.values(ACCOUNT_SETTINGS),
};

export const PREFERENCE_SETTINGS_SOURCES: readonly SettingsSearchSource[] = [
  PREFERENCES_HUB_TOP_SOURCE,
  APPEARANCE_OPTIONS_SOURCE,
  PREFERENCES_HUB_REST_SOURCE,
  GENERAL_SOURCE,
  VOICE_INPUT_SOURCE,
  TOOL_SUMMARY_TRANSLATION_SOURCE,
  ACCOUNT_SOURCE,
];

export {
  ACCOUNT_SETTINGS,
  GENERAL_SETTINGS,
  PREFERENCES_HUB_SETTINGS,
  TOOL_SUMMARY_TRANSLATION_SETTINGS,
  VOICE_INPUT_SETTINGS,
};
