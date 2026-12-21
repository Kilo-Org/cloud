import { SUPPORT_EMAIL } from '@kilocode/app-shared/support';
import { type ParseKeys } from 'i18next';

/** The mailto destination for the shared support address. */
export const SUPPORT_MAILTO_URL = `mailto:${SUPPORT_EMAIL}`;

/** One external install destination offered by the Support screen. */
export type SupportInstallLink = Readonly<{
  id: 'desktop' | 'vscode' | 'jetbrains' | 'cli' | 'all';
  labelKey: ParseKeys;
  url: string;
}>;

/**
 * The native install rows that mirror the web Support card: Kilo Desktop,
 * VS Code, JetBrains IDEs, the CLI, and the full install options page.
 */
export const SUPPORT_INSTALL_LINKS: readonly SupportInstallLink[] = [
  {
    id: 'desktop',
    labelKey: 'support.install.desktop',
    url: 'https://kilo.ai/install#desktop-downloads',
  },
  {
    id: 'vscode',
    labelKey: 'support.install.vscode',
    url: 'https://marketplace.visualstudio.com/items?itemName=kilocode.kilo-code',
  },
  {
    id: 'jetbrains',
    labelKey: 'support.install.jetbrains',
    url: 'https://plugins.jetbrains.com/plugin/28350-kilo-code',
  },
  {
    id: 'cli',
    labelKey: 'agentChat.sessionFilter.platformCli',
    url: 'https://kilo.ai/install#cli',
  },
  {
    id: 'all',
    labelKey: 'support.install.all',
    url: 'https://kilo.ai/install',
  },
];
