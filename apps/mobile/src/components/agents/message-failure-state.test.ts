/* eslint-disable max-lines -- The failure selector and the every-catalog label check share one subject. */
import { describe, expect, it } from 'vitest';

import { type MessageInfo } from '@kilocode/cloud-agent-sdk';

import { CATALOG_LOADERS } from '@/i18n/catalogs';
import { i18n } from '@/i18n';
import { SUPPORTED_LANGUAGES } from '@/i18n/languages';

import {
  composeFailureLabel,
  CREDITS_DELIVERY_REASON,
  isGenericResponseFailure,
  type MessageDeliveryStatement,
  messageFailureLabel,
  NON_RETRYABLE_ASSISTANT_ERRORS,
  selectMessageFailure,
} from './message-failure-state';

function userInfo(): MessageInfo {
  return {
    id: 'u1',
    sessionID: 'ses_1',
    role: 'user',
    time: { created: 1_761_000_000_000 },
    agent: 'build',
    model: { providerID: 'openrouter', modelID: 'anthropic/claude-sonnet-4' },
  };
}

type AssistantError = NonNullable<Extract<MessageInfo, { role: 'assistant' }>['error']>;

/** The Kilo gateway's answer to a paid request from an account with no balance. */
const GATEWAY_CREDITS_BODY = JSON.stringify({
  error: {
    title: 'Paid Model - Credits Required',
    message: 'Add credits to continue, or switch to a free model',
    balance: 0,
    buyCreditsUrl: 'https://app.kilo.ai/profile',
  },
  error_type: 'usage_limit_exceeded',
});

function assistantInfo(errorName: string): MessageInfo {
  return {
    id: 'a1',
    sessionID: 'ses_1',
    role: 'assistant',
    time: { created: 1_761_000_000_000 },
    // Deliberately carries raw provider text; the helper must never surface it.
    error: {
      name: errorName,
      data: { message: 'RAW_PROVIDER_TEXT' },
    } as unknown as AssistantError,
    parentID: 'u1',
    modelID: 'anthropic/claude-sonnet-4',
    providerID: 'kilo',
    mode: 'code',
    agent: 'build',
    path: { cwd: '/', root: '/' },
    cost: 0,
    tokens: { total: 0, input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
  };
}

function assistantInfoWithoutError(): MessageInfo {
  const info = assistantInfo('ProviderAuthError') as Extract<MessageInfo, { role: 'assistant' }>;
  delete info.error;
  return info;
}

/** One catalog value by its dotted path, from a loaded catalog object. */
function catalogString(catalog: unknown, path: string): string {
  let value: unknown = catalog;
  for (const key of path.split('.')) {
    if (value === null || typeof value !== 'object') {
      value = undefined;
      break;
    }
    value = (value as Record<string, unknown>)[key];
  }
  if (typeof value !== 'string') {
    throw new TypeError(`no catalog string at ${path}`);
  }
  return value;
}

describe('selectMessageFailure', () => {
  it('returns null when there is no failed delivery and no assistant error', () => {
    expect(selectMessageFailure({ info: userInfo() })).toBeNull();
    expect(selectMessageFailure({ info: assistantInfo('UnknownError') })).not.toBeNull();
  });

  it('returns null for a queued delivery state', () => {
    expect(
      selectMessageFailure({ info: userInfo(), deliveryState: { status: 'queued' } })
    ).toBeNull();
  });

  describe('delivery', () => {
    it('maps every delivery reason to fixed copy and never emits raw error text', () => {
      const cases = [
        {
          reason: 'interrupted',
          title: 'You stopped this message.',
          detail: null,
          error: false,
        },
        {
          reason: 'exhausted',
          title: 'Message not sent',
          detail: 'We could not deliver this message after several attempts.',
          error: true,
        },
      ] as const;

      for (const { reason, title, detail, error } of cases) {
        const result = selectMessageFailure({
          info: userInfo(),
          deliveryState: { status: 'failed', error: 'RAW_TRANSPORT_TEXT', reason },
        });
        expect(result).not.toBeNull();
        expect(result?.kind).toBe('delivery');
        expect(result?.side).toBe('user');
        expect(result?.error).toBe(error);
        expect(result?.title).toBe(title);
        expect(result?.detail).toBe(detail);
        expect(result?.title).not.toContain('RAW_TRANSPORT_TEXT');
        expect(result?.detail ?? '').not.toContain('RAW_TRANSPORT_TEXT');
        // The raw transport text stays reachable behind the copy action only.
        expect(result?.copyDetail).toBe('RAW_TRANSPORT_TEXT');
        expect(result?.canRetry).toBe(true);
        expect(result?.canCopy).toBe(true);
      }
    });

    it('states an agent-execution failure in the assistant-failure copy and names the failed run', () => {
      const result = selectMessageFailure({
        info: userInfo(),
        deliveryState: { status: 'failed', error: 'RAW_TRANSPORT_TEXT', reason: 'execution' },
      });
      expect(result).not.toBeNull();
      expect(result?.kind).toBe('delivery');
      // The row is the user's question, but the statement is the failed
      // response: it takes the assistant's column, not the bubble's.
      expect(result?.side).toBe('assistant');
      expect(result?.error).toBe(true);
      expect(result?.title).toBe('Response failed');
      // The second line names what failed, where the provider's own failures
      // state their reason.
      expect(result?.detail).toBe('The agent could not run this message.');
      expect(result?.copyDetail).toBe('RAW_TRANSPORT_TEXT');
      expect(result?.canRetry).toBe(true);
      expect(result?.canCopy).toBe(true);
    });

    it('names a GitHub credential denial on a first send, before any preparation row exists', () => {
      const copy = 'GitHub did not issue a repository credential. Try again shortly.';
      for (const error of [copy, copy.replace(/\.$/u, '')]) {
        const result = selectMessageFailure({
          info: userInfo(),
          deliveryState: { status: 'failed', error, reason: 'execution' },
        });
        expect(result?.detailKey, error).toBe(
          'agentChat.preparation.errorGithubInstallationTokenRejected'
        );
        expect(result?.detail, error).toBe(copy);
        // The denial is transient, so the failed turn keeps both actions.
        expect(result?.canRetry, error).toBe(true);
        expect(result?.canCopy, error).toBe(true);
      }
    });

    it('keeps the generic run-failure line for another execution error', () => {
      const result = selectMessageFailure({
        info: userInfo(),
        deliveryState: { status: 'failed', error: 'The sandbox was lost', reason: 'execution' },
      });
      expect(result?.detailKey).toBe('agentChat.messageFailure.deliveryExecution');
      expect(result?.detail).toBe('The agent could not run this message.');
    });

    it('leaves the denial to a failed preparation row that already states it', () => {
      const result = selectMessageFailure({
        info: userInfo(),
        deliveryState: {
          status: 'failed',
          error: 'GitHub did not issue a repository credential. Try again shortly.',
          reason: 'execution',
        },
        preparationStatesGithubCredentialDenial: true,
      });
      expect(result?.detailKey).toBe('agentChat.messageFailure.deliveryExecution');
      expect(result?.detail).toBe('The agent could not run this message.');
      expect(result?.canRetry).toBe(true);
    });

    it('states the balance that refused the send, with Add credits and no Retry', () => {
      const result = selectMessageFailure({
        info: userInfo(),
        deliveryState: { status: 'failed', error: '', reason: 'credits' },
      });
      expect(result).not.toBeNull();
      expect(result?.kind).toBe('delivery');
      // The send never left, so the statement sits under the person's own bubble.
      expect(result?.side).toBe('user');
      expect(result?.error).toBe(true);
      expect(result?.title).toBe('Not enough credits to send this message.');
      // The action under it carries the recovery; a detail line would repeat the
      // cause the title already names.
      expect(result?.detailKey).toBeNull();
      expect(result?.detail).toBeNull();
      expect(result?.copyDetail).toBe('');
      // A re-send meets the same balance, so the row offers the action that
      // settles it instead of a Retry.
      expect(result?.canRetry).toBe(false);
      expect(result?.canAddCredits).toBe(true);
      expect(result?.canCopy).toBe(true);
    });

    it('offers Add credits on a refused send even where a re-send is impossible', () => {
      const result = selectMessageFailure({
        info: userInfo(),
        deliveryState: { status: 'failed', error: '', reason: 'credits' },
        retryAvailable: false,
      });
      expect(result?.canRetry).toBe(false);
      expect(result?.canAddCredits).toBe(true);
    });

    it('exposes no copy detail when the delivery failure carries no transport text', () => {
      const result = selectMessageFailure({
        info: userInfo(),
        deliveryState: { status: 'failed', error: '', reason: 'exhausted' },
      });
      expect(result?.copyDetail).toBe('');
    });
  });

  describe('assistant', () => {
    it('returns null for an assistant info with no error', () => {
      expect(selectMessageFailure({ info: assistantInfoWithoutError() })).toBeNull();
    });

    it('never carries a copy detail for an assistant row', () => {
      const result = selectMessageFailure({ info: assistantInfo('APIError') });
      expect(result?.copyDetail).toBe('');
    });

    it('derives a fixed detail line from every classified error name and never emits provider text', () => {
      const cases = [
        ['ProviderAuthError', 'The provider rejected the request.'],
        ['ContextOverflowError', 'The conversation is too long for the model.'],
        ['APIError', 'The provider returned an error.'],
        ['MessageOutputLengthError', "The response reached the model's output limit."],
        ['StructuredOutputError', 'The response did not match the required format.'],
      ] as const;

      for (const [name, detail] of cases) {
        const result = selectMessageFailure({ info: assistantInfo(name) });
        expect(result, name).not.toBeNull();
        expect(result?.kind).toBe('assistant');
        expect(result?.side).toBe('assistant');
        expect(result?.title).toBe('Response failed');
        expect(result?.detail, name).toBe(detail);
        expect(result?.detail).not.toContain('RAW_PROVIDER_TEXT');
        expect(result?.canCopy).toBe(false);
      }
    });

    it('adds no detail line for an unknown error name, which the title states', () => {
      const result = selectMessageFailure({ info: assistantInfo('UnknownError') });
      expect(result?.title).toBe('Response failed');
      expect(result?.detail).toBeNull();
      expect(JSON.stringify(result)).not.toContain('RAW_PROVIDER_TEXT');
    });

    it('states a stopped generation as a neutral status, with no error title and no action', () => {
      const result = selectMessageFailure({ info: assistantInfo('MessageAbortedError') });
      expect(result).not.toBeNull();
      expect(result?.kind).toBe('assistant');
      expect(result?.side).toBe('assistant');
      // Stopping is not a failure: no marker, no error heading, and the stop is
      // the action the person already took, so nothing offers another one.
      expect(result?.error).toBe(false);
      expect(result?.titleKey).toBe('agentChat.messageFailure.assistantStopped');
      expect(result?.title).toBe('The response was stopped.');
      expect(result?.title).not.toBe('Response failed');
      expect(result?.detail).toBeNull();
      expect(result?.canRetry).toBe(false);
      expect(result?.canAddCredits).toBe(false);
      expect(result?.canCopy).toBe(false);
      expect(JSON.stringify(result)).not.toContain('RAW_PROVIDER_TEXT');
    });

    it('states a chat answer the person stopped under its words, with the Retry and Copy the chat offers', () => {
      const deliveryState = { status: 'failed', error: '', reason: 'interrupted' } as const;
      const result = selectMessageFailure({ info: assistantInfoWithoutError(), deliveryState });
      expect(result?.side).toBe('assistant');
      expect(result?.error).toBe(false);
      expect(result?.titleKey).toBe('agentChat.messageFailure.assistantStopped');
      expect(result?.detail).toBeNull();
      expect(result?.canRetry).toBe(true);
      expect(result?.canCopy).toBe(true);
      expect(
        selectMessageFailure({
          info: assistantInfoWithoutError(),
          deliveryState,
          retryAvailable: false,
        })?.canRetry
      ).toBe(false);
    });

    it('states a chat failure that hangs off the words a stopped answer left', () => {
      const result = selectMessageFailure({
        info: assistantInfoWithoutError(),
        deliveryState: {
          status: 'failed',
          error: '',
          reason: 'chat-response',
          detailKey: 'modelChat.connectionLost',
        },
      });
      expect(result?.side).toBe('assistant');
      expect(result?.error).toBe(true);
      expect(result?.titleKey).toBe('agentChat.messageFailure.assistantTitle');
      expect(result?.detailKey).toBe('modelChat.connectionLost');
      expect(result?.canRetry).toBe(true);

      const refused = selectMessageFailure({
        info: assistantInfoWithoutError(),
        deliveryState: { status: 'failed', error: '', reason: 'credits' },
      });
      expect(refused?.side).toBe('assistant');
      expect(refused?.canAddCredits).toBe(true);
      expect(refused?.canRetry).toBe(false);
    });

    it('sets canRetry false only for NON_RETRYABLE_ASSISTANT_ERRORS', () => {
      for (const name of NON_RETRYABLE_ASSISTANT_ERRORS) {
        const result = selectMessageFailure({ info: assistantInfo(name) });
        expect(result?.canRetry).toBe(false);
      }
    });

    it('sets canRetry true for an assistant error outside the non-retryable set', () => {
      const result = selectMessageFailure({ info: assistantInfo('APIError') });
      expect(result?.canRetry).toBe(true);
    });

    it('does not offer Retry when the gateway marked the failure non-retryable', () => {
      const info = assistantInfo('APIError') as Extract<MessageInfo, { role: 'assistant' }>;
      info.error = {
        name: 'APIError',
        data: { message: 'RAW_PROVIDER_TEXT', isRetryable: false },
      };

      const result = selectMessageFailure({ info });

      expect(result?.canRetry).toBe(false);
      // The row has no recovery action left, so the detail line states that the
      // refusal is final instead of repeating the transient-failure line.
      expect(result?.detailKey).toBe('agentChat.messageFailure.assistantProviderRefused');
      expect(result?.detail).toBe('The provider refused this request and it cannot be retried.');
      expect(JSON.stringify(result)).not.toContain('RAW_PROVIDER_TEXT');
    });

    it('states a credits refusal the gateway named, and offers the action that settles it', () => {
      const info = assistantInfo('APIError') as Extract<MessageInfo, { role: 'assistant' }>;
      info.error = {
        name: 'APIError',
        data: {
          message: 'RAW_PROVIDER_TEXT',
          statusCode: 402,
          isRetryable: false,
          responseBody: GATEWAY_CREDITS_BODY,
        },
      };

      const result = selectMessageFailure({ info });

      expect(result?.detailKey).toBe('agentChat.messageFailure.assistantCreditsRefusal');
      expect(result?.detail).toBe(i18n.t('agentChat.messageFailure.assistantCreditsRefusal'));
      expect(result?.detail).toBe('Not enough credits for this request.');
      // A session can run anywhere, so the statement never names the execution
      // surface the account did not choose.
      expect(result?.detail).not.toContain('Cloud Agent');
      expect(result?.canAddCredits).toBe(true);
      // The same request meets the same block, so the row keeps no resend.
      expect(result?.canRetry).toBe(false);
      expect(JSON.stringify(result)).not.toContain('RAW_PROVIDER_TEXT');
    });

    it('accepts the gateway name the direct-provider path answers with', () => {
      const info = assistantInfo('APIError') as Extract<MessageInfo, { role: 'assistant' }>;
      info.error = {
        name: 'APIError',
        data: {
          message: 'RAW_PROVIDER_TEXT',
          statusCode: 402,
          isRetryable: false,
          responseBody:
            '{"error":{"message":"Insufficient credits"},"error_type":"insufficient_credits"}',
        },
      };

      expect(selectMessageFailure({ info })?.canAddCredits).toBe(true);
    });

    it('keeps the final-refusal line for a payment status a provider key caused', () => {
      const info = assistantInfo('APIError') as Extract<MessageInfo, { role: 'assistant' }>;
      info.error = {
        name: 'APIError',
        data: {
          message: 'RAW_PROVIDER_TEXT',
          statusCode: 402,
          isRetryable: false,
          responseBody: '{"error":{"message":"Upstream request failed"}}',
        },
      };

      const result = selectMessageFailure({ info });

      expect(result?.detailKey).toBe('agentChat.messageFailure.assistantProviderRefused');
      expect(result?.canAddCredits).toBe(false);
    });

    it('does not read a payment status alone as a credit block', () => {
      const info = assistantInfo('APIError') as Extract<MessageInfo, { role: 'assistant' }>;
      info.error = {
        name: 'APIError',
        data: { message: 'RAW_PROVIDER_TEXT', statusCode: 402, isRetryable: false },
      };

      expect(selectMessageFailure({ info })?.canAddCredits).toBe(false);
    });

    it('keeps Retry when the gateway marked the failure retryable', () => {
      const info = assistantInfo('APIError') as Extract<MessageInfo, { role: 'assistant' }>;
      info.error = {
        name: 'APIError',
        data: { message: 'RAW_PROVIDER_TEXT', isRetryable: true },
      };

      const result = selectMessageFailure({ info });

      expect(result?.canRetry).toBe(true);
      expect(result?.detailKey).toBe('agentChat.messageFailure.assistantProviderError');
    });

    it('keeps Retry for a session written before the retryability flag existed', () => {
      const info = assistantInfo('APIError') as Extract<MessageInfo, { role: 'assistant' }>;
      info.error = {
        name: 'APIError',
        data: { message: 'RAW_PROVIDER_TEXT' },
      } as unknown as AssistantError;

      const result = selectMessageFailure({ info });

      expect(result?.canRetry).toBe(true);
      expect(result?.detailKey).toBe('agentChat.messageFailure.assistantProviderError');
    });

    it('never sets canCopy true for an assistant row', () => {
      const result = selectMessageFailure({ info: assistantInfo('APIError') });
      expect(result?.canCopy).toBe(false);
    });
  });

  describe('retryAvailable', () => {
    it('keeps an assistant failure copy but drops Retry for a session that cannot send', () => {
      const result = selectMessageFailure({
        info: assistantInfo('APIError'),
        retryAvailable: false,
      });

      expect(result?.title).toBe('Response failed');
      expect(result?.detail).toBe('The provider returned an error.');
      expect(result?.canRetry).toBe(false);
    });

    it('drops Retry from a delivery failure and keeps its copy action', () => {
      const result = selectMessageFailure({
        info: userInfo(),
        deliveryState: { status: 'failed', error: 'RAW_TRANSPORT_TEXT', reason: 'exhausted' },
        retryAvailable: false,
      });

      expect(result?.detail).toBe('We could not deliver this message after several attempts.');
      expect(result?.canRetry).toBe(false);
      expect(result?.canCopy).toBe(true);
    });

    it('leaves the provider verdict in charge when the caller does not say', () => {
      expect(selectMessageFailure({ info: assistantInfo('APIError') })?.canRetry).toBe(true);
      expect(
        selectMessageFailure({ info: assistantInfo('APIError'), retryAvailable: true })?.canRetry
      ).toBe(true);
    });
  });
});

/**
 * A failed preparation states its own cause in the group it renders, so the
 * question's row keeps only its actions where its statement would repeat the
 * same failed turn. Only the statement with no cause of its own is that
 * generic; every classified cause stays readable in the row.
 */
describe('isGenericResponseFailure', () => {
  const failureFor = (input: { deliveryState?: MessageDeliveryStatement; info?: MessageInfo }) =>
    selectMessageFailure({
      info: input.info ?? userInfo(),
      ...(input.deliveryState === undefined ? {} : { deliveryState: input.deliveryState }),
    });

  it('reads a failed run and an unclassified assistant error as generic', () => {
    const execution = failureFor({
      deliveryState: { status: 'failed', error: '', reason: 'execution' },
    });
    expect(execution).not.toBeNull();
    expect(execution && isGenericResponseFailure(execution)).toBe(true);

    const unknown = failureFor({ info: assistantInfo('UnknownError') });
    expect(unknown).not.toBeNull();
    expect(unknown && isGenericResponseFailure(unknown)).toBe(true);
  });

  it('keeps every classified cause, and every failure of the send itself', () => {
    const cases: (MessageInfo | MessageDeliveryStatement)[] = [
      { status: 'failed', error: '', reason: CREDITS_DELIVERY_REASON },
      { status: 'failed', error: 'RAW_TRANSPORT_TEXT', reason: 'exhausted' },
      { status: 'failed', error: '', reason: 'interrupted' },
      assistantInfo('ProviderAuthError'),
      assistantInfo('ContextOverflowError'),
      assistantInfo('APIError'),
    ];

    for (const entry of cases) {
      const failure =
        'status' in entry ? failureFor({ deliveryState: entry }) : failureFor({ info: entry });
      expect(failure, JSON.stringify(entry)).not.toBeNull();
      expect(failure && isGenericResponseFailure(failure), JSON.stringify(entry)).toBe(false);
    }
  });
});

/**
 * The failed row's label is the one place the footer copy and a failure title
 * meet, and the titles end their own sentence in most catalogs. Every language
 * is checked here because the doubled stop was a per-catalog property: `de`
 * shipped "fehlgeschlagen.. Du kannst es erneut versuchen." while `en` was
 * right, so a spot check in one language could not see it.
 */
describe('messageFailureLabel', () => {
  // Unicode's own sentence-ending class, plus the ellipsis the catalogs use, so
  // a terminator the implementation's set misses is judged a terminator here.
  const TERMINATOR = /[\p{Sentence_Terminal}\u2026]/u;
  const TRAILING_TERMINATORS = /[\p{Sentence_Terminal}\u2026]+$/u;
  // Any two sentence ends in a row, from the same script or not: a terminator
  // the implementation misses still lands next to the template's own.
  const ADJACENT_TERMINATORS = /[\p{Sentence_Terminal}\u2026]{2}/u;
  const PLACEHOLDER = '{{title}}';

  it('states the failure once, in one terminator, in every catalog', async () => {
    try {
      for (const language of SUPPORTED_LANGUAGES) {
        // The active language is one piece of global i18next state, so each
        // catalog has to be measured before the next one is selected.
        // eslint-disable-next-line no-await-in-loop
        await i18n.changeLanguage(language);
        const catalog: unknown = CATALOG_LOADERS[language]();
        for (const titleKey of [
          'agentChat.messageFailure.deliveryTitle',
          'agentChat.messageFailure.assistantTitle',
        ]) {
          for (const canRetry of [true, false]) {
            const where = `${language} ${titleKey} canRetry=${canRetry}`;
            const label = messageFailureLabel({ titleKey, canRetry, error: true });
            expect(label, where).not.toMatch(ADJACENT_TERMINATORS);

            const template = catalogString(
              catalog,
              canRetry
                ? 'agentChat.messageBubble.failureRetryAvailable'
                : 'agentChat.messageBubble.failure'
            );
            const title = i18n.t(titleKey);
            const placeholder = template.indexOf(PLACEHOLDER);
            const head = template.slice(0, placeholder);
            const tail = template.slice(placeholder + PLACEHOLDER.length);
            // The label is the template's own text around the title, nothing
            // else, so the retry line is neither lost nor duplicated.
            expect(label.startsWith(head), where).toBe(true);
            expect(label.endsWith(tail), where).toBe(true);

            const middle = label.slice(head.length, label.length - tail.length);
            const templateEndsTheSentence = TERMINATOR.test(tail.slice(0, 1));
            // A template that supplies the sentence end replaces the title's
            // own; a bare `{{title}}` template leaves the title untouched.
            expect(middle, where).toBe(
              templateEndsTheSentence ? title.replace(TRAILING_TERMINATORS, '') : title
            );
          }
        }
      }
    } finally {
      await i18n.changeLanguage('en');
    }
  });

  it('speaks a neutral status as its own title in every catalog', async () => {
    try {
      for (const language of SUPPORTED_LANGUAGES) {
        // eslint-disable-next-line no-await-in-loop
        await i18n.changeLanguage(language);
        const catalog: unknown = CATALOG_LOADERS[language]();
        for (const titleKey of [
          'agentChat.messageFailure.deliveryInterrupted',
          'agentChat.messageFailure.assistantStopped',
        ]) {
          for (const canRetry of [true, false]) {
            const where = `${language} ${titleKey} canRetry=${canRetry}`;
            const label = messageFailureLabel({ titleKey, canRetry, error: false });
            // The row draws one line and speaks it: no failure template, so no
            // catalog can open the stop with an error word.
            expect(label, where).toBe(catalogString(catalog, titleKey));
          }
        }
      }
    } finally {
      await i18n.changeLanguage('en');
    }
  });

  it('keeps the German delivery failure to one full stop', async () => {
    await i18n.changeLanguage('de');
    try {
      expect(
        messageFailureLabel({
          titleKey: 'agentChat.messageFailure.deliveryTitle',
          canRetry: true,
          error: true,
        })
      ).toBe('Die Zustellung ist fehlgeschlagen. Du kannst es erneut versuchen.');
      expect(
        messageFailureLabel({
          titleKey: 'agentChat.messageFailure.assistantTitle',
          canRetry: false,
          error: true,
        })
      ).toBe('Die Antwort konnte nicht erstellt werden.');
      // A stop is a status, so the label is the title alone.
      expect(
        messageFailureLabel({
          titleKey: 'agentChat.messageFailure.assistantStopped',
          canRetry: false,
          error: false,
        })
      ).toBe('Die Erstellung der Antwort wurde abgebrochen.');
    } finally {
      await i18n.changeLanguage('en');
    }
  });
});

describe('composeFailureLabel', () => {
  it('leaves one terminator when the title ends its sentence and the template adds one', () => {
    expect(composeFailureLabel('Die Zustellung ist fehlgeschlagen.', '{{title}}. Weiter.')).toBe(
      'Die Zustellung ist fehlgeschlagen. Weiter.'
    );
  });

  it('adds the template terminator to a title that has none', () => {
    expect(composeFailureLabel('Failed to deliver', '{{title}}. Retry available.')).toBe(
      'Failed to deliver. Retry available.'
    );
  });

  it('keeps a title whose sentence end is not in Latin script', () => {
    expect(composeFailureLabel('ส่งไม่สำเร็จ。', '{{title}}')).toBe('ส่งไม่สำเร็จ。');
    expect(composeFailureLabel('送信に失敗しました。', '{{title}}。再試行できます。')).toBe(
      '送信に失敗しました。再試行できます。'
    );
  });

  it('drops a terminator the template itself replaces, whatever script it is in', () => {
    expect(composeFailureLabel('Falha！', '{{title}}。 Tente de novo.')).toBe(
      'Falha。 Tente de novo.'
    );
  });

  it('keeps the template text before the title', () => {
    expect(composeFailureLabel('تعذّر تسليم الرسالة.', 'خطأ: {{title}}.')).toBe(
      'خطأ: تعذّر تسليم الرسالة.'
    );
  });
});

/**
 * The gateway's credits refusal reaches a session that runs in the cloud and one
 * that runs on a computer the person connected, so the statement names the
 * account's credits for the request and never the surface the person did not
 * choose. Every language is checked: a translator works from the key name and
 * its context, and one locale that keeps the old product name would state the
 * wrong cause on the rows of that language.
 */
describe('credits refusal copy', () => {
  const CREDITS_KEYS = [
    'agentChat.messageFailure.assistantCreditsRefusal',
    'agentChat.session.notEnoughCredits',
  ] as const;

  it('names no execution surface in any catalog', async () => {
    try {
      for (const language of SUPPORTED_LANGUAGES) {
        // The active language is one piece of global i18next state, so each
        // catalog has to be measured before the next one is selected.
        // eslint-disable-next-line no-await-in-loop
        await i18n.changeLanguage(language);
        const catalog: unknown = CATALOG_LOADERS[language]();
        for (const key of CREDITS_KEYS) {
          expect(catalogString(catalog, key), `${language} ${key}`).not.toContain('Cloud Agent');
        }
      }
    } finally {
      await i18n.changeLanguage('en');
    }
  });

  it('states the cause for the request in the language the finding reported', async () => {
    try {
      await i18n.changeLanguage('pt-BR');
      expect(i18n.t('agentChat.messageFailure.assistantCreditsRefusal')).toBe(
        'Créditos insuficientes para esta solicitação.'
      );
      expect(i18n.t('agentChat.session.notEnoughCredits')).toBe(
        'Créditos insuficientes para esta solicitação. Adicione créditos e tente novamente.'
      );
    } finally {
      await i18n.changeLanguage('en');
    }
  });
});
