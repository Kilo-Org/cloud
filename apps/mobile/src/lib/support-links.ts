import { SUPPORT_EMAIL } from '@kilocode/app-shared/support';

/** The support address as a `mailto:` link, built from the shared banner address. */
export const SUPPORT_MAILTO_URL = `mailto:${SUPPORT_EMAIL}`;

/** The canonical install destinations the web Support card links to. */
export const INSTALL_URLS = {
  desktop: 'https://kilo.ai/install#desktop-downloads',
  vscode: 'https://marketplace.visualstudio.com/items?itemName=kilocode.kilo-code',
  jetbrains: 'https://plugins.jetbrains.com/plugin/28350-kilo-code',
  cli: 'https://kilo.ai/install#cli',
  all: 'https://kilo.ai/install',
} as const;
