import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

import { defineRule, eslintCompatPlugin } from '@oxlint/plugins';

const EXTENSION_RELATIVE_PATH =
  '../../modules/notification-focus-filter/ios/NotificationServiceExtension/NotificationService.swift';
const REQUIRED_READ = 'NotificationFocusFilterStorage.isAgentProgressAllowed()';
const FORBIDDEN_PAYLOAD_CLASSIFICATION =
  /\bagentKind\b|\bpushField\b|cloud_agent_session|active_agents_glanceable|attention/;

function stripComments(source: string): string {
  return source
    .replaceAll(/\/\*[\s\S]*?\*\//g, match => match.replaceAll(/[^\n]/g, ''))
    .replaceAll(/\/\/[^\n]*/g, '');
}

function isFocusFilterWrapper(filename: string): boolean {
  return /(?:^|[\\/])src[\\/]lib[\\/]notification-focus-filter\.ts$/.test(filename);
}

/**
 * The server's `iosMutableContentForPushData` routes only agent-progress pushes
 * through the iOS notification service extension, so the extension must apply
 * the stored Focus choice without re-deriving the push kind from the payload.
 */
const noPayloadClassificationRule = defineRule({
  meta: {
    type: 'problem',
    docs: {
      description:
        'Require the iOS notification service extension to apply the stored Focus choice without classifying push payloads.',
    },
    messages: {
      payloadClassification:
        'Keep push classification in the shared classifier: the extension must apply NotificationFocusFilterStorage.isAgentProgressAllowed() to every push the server routes to it.',
      extensionUnreadable:
        'Could not read the iOS notification service extension at {{path}}; keep the extension at that path or update the notification-focus-extension rule.',
    },
  },
  createOnce(context) {
    return {
      Program(node) {
        if (!isFocusFilterWrapper(context.filename)) return;
        const extensionPath = resolve(dirname(context.filename), EXTENSION_RELATIVE_PATH);
        let source: string;
        try {
          source = readFileSync(extensionPath, 'utf8');
        } catch {
          context.report({
            node,
            messageId: 'extensionUnreadable',
            data: { path: extensionPath },
          });
          return;
        }
        const body = stripComments(source);
        if (!body.includes(REQUIRED_READ) || FORBIDDEN_PAYLOAD_CLASSIFICATION.test(body)) {
          context.report({ node, messageId: 'payloadClassification' });
        }
      },
    };
  },
});

const notificationFocusExtensionPlugin = eslintCompatPlugin({
  meta: { name: 'notification-focus-extension' },
  rules: {
    'no-payload-classification': noPayloadClassificationRule,
  },
});

export default notificationFocusExtensionPlugin;
