export const SUPPORT_EMAIL = 'hi@kilo.ai';
export const SECURITY_EMAIL = 'support@kilo.ai';

export const INSTALL_URLS = {
  all: 'https://kilo.ai/install',
  desktop: 'https://kilo.ai/install#desktop-downloads',
  vscode: 'https://marketplace.visualstudio.com/items?itemName=kilocode.kilo-code',
  jetbrains: 'https://plugins.jetbrains.com/plugin/28350-kilo-code',
  cli: 'https://kilo.ai/install#cli',
} as const;

export {
  SUPPORT_ACCESS_REASONS,
  SUPPORT_GRANT_LOOKUP_FAILED_REASON,
  isSupportAccessReason,
  type SupportAccessReason,
} from './organizations/support-access';
