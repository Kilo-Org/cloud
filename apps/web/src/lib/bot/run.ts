import { createBotRequest, updateBotRequest } from '@/lib/bot/request-logging';
import { runBotAgent } from '@/lib/bot/agent-runner';
import {
  discardUploadedAttachments,
  extractAndUploadAttachments,
  type UploadedBotAttachments,
} from '@/lib/bot/attachments';
import { getBotPlatform } from '@/lib/bot/platforms';
import type { BotPlatform } from '@/lib/bot/platforms/types';
import type { PlatformIntegration, User } from '@kilocode/db';
import type { Message, Thread } from 'chat';
import { captureException } from '@sentry/nextjs';

export async function processLinkedMessage({
  thread,
  message,
  platformIntegration,
  user,
}: {
  thread: Thread;
  message: Message;
  platformIntegration: PlatformIntegration;
  user: User;
}) {
  const botPlatform = await getBotPlatform(thread.adapter);

  const authorization = await botPlatform.authorizeBotActions?.({
    thread,
    message,
    platformIntegration,
  });
  if (authorization && !authorization.allowed) {
    await botPlatform.withAuthContext({
      platformIntegration,
      fn: () => thread.post({ markdown: authorization.markdown }),
    });
    return;
  }

  const stopProcessingIndicator = await botPlatform.startProcessingIndicator({
    thread,
    messageId: message.id,
    status: 'Thinking...',
    platformIntegration,
  });

  let handedOff = false;
  try {
    let botRequestId: string;
    try {
      botRequestId = await createBotRequest({
        createdBy: user.id,
        organizationId: platformIntegration.owned_by_organization_id ?? null,
        platformIntegrationId: platformIntegration.id,
        platform: thread.adapter.name,
        platformThreadId: thread.id,
        platformMessageId: message.id,
        userMessage: message.text,
        modelUsed: undefined,
      });
    } catch (error) {
      captureException(error, {
        tags: { component: 'kilo-bot', op: 'create-bot-request' },
        extra: {
          platform: thread.adapter.name,
          platformIntegrationId: platformIntegration.id,
          userId: user.id,
          threadId: thread.id,
          messageId: message.id,
        },
      });
      await botPlatform.withAuthContext({
        platformIntegration,
        fn: () =>
          thread.post({
            markdown:
              'Sorry, I could not start processing your message because of an internal error. Please try again in a moment.',
          }),
      });
      return;
    }

    handedOff = await processMessage({
      thread,
      message,
      platformIntegration,
      user,
      botRequestId,
    });
  } finally {
    await stopProcessingIndicator({ handedOff });
  }
}

async function processMessage({
  thread,
  message,
  platformIntegration,
  user,
  botRequestId,
}: {
  thread: Thread;
  message: Message;
  platformIntegration: PlatformIntegration;
  user: User;
  botRequestId: string;
}): Promise<boolean> {
  const startedAt = Date.now();
  const botPlatform = await getBotPlatform(thread.adapter);

  // Upload all supported files through the canonical attachments contract so
  // mixed image/document messages share one path and one five-file limit.
  let uploadedAttachments: UploadedBotAttachments | undefined;
  try {
    const fetchAttachmentUrl = await resolveAttachmentUrlFetcher({
      botPlatform,
      platformIntegration,
      message,
    });
    uploadedAttachments = await extractAndUploadAttachments(message, user.id, {
      fetchAttachmentUrl,
    });
  } catch (error) {
    console.error(
      '[KiloBot] Failed to extract/upload attachments, continuing without them:',
      error
    );
    captureException(error, {
      tags: { component: 'kilo-bot', op: 'extract-upload-attachments' },
    });
  }

  try {
    const result = await runBotAgent({
      thread,
      message,
      rawMessage: message,
      platformIntegration,
      user,
      botRequestId,
      prompt: message.text,
      attachments: uploadedAttachments?.attachments,
      declinedAttachmentFilenames: uploadedAttachments?.declinedFilenames,
      actorLogin: message.author.userName,
    });

    updateBotRequest(botRequestId, {
      ...(result.startedCloudAgentSession ? {} : { status: 'completed' }),
      steps: [...result.collectedSteps],
      responseTimeMs: result.responseTimeMs,
    });

    if (!result.startedCloudAgentSession) {
      // The run never handed these files to a session, so release their
      // pending rows and objects now. The reclaim starts before the reply and
      // is still awaited before returning, so the user is not held behind
      // storage work and the invocation does not leave it behind.
      const discarded = discardUploadedAttachments(user.id, uploadedAttachments);
      if (!result.replyAlreadyPosted) {
        await botPlatform.withAuthContext({
          platformIntegration,
          fn: () => thread.post({ markdown: result.finalText }),
        });
      }
      await discarded;
    }

    return result.startedCloudAgentSession;
  } catch (error) {
    // The message can hold SQL with bound values or an upstream response, so
    // only Sentry receives it. The thread, the request row and the log get the
    // error's class and the request id that finds the Sentry event.
    const errorName = error instanceof Error ? error.name : 'UnknownError';
    captureException(error, {
      tags: { component: 'kilo-bot', op: 'run-bot-agent' },
      extra: { botRequestId },
    });

    // A started session's rows are already linked, so this only reclaims the
    // uploads of a run that failed before a session took them. Start it before
    // the error reply and await it at the end of the branch.
    const discarded = discardUploadedAttachments(user.id, uploadedAttachments);

    updateBotRequest(botRequestId, {
      status: 'error',
      errorMessage: errorName,
      responseTimeMs: Date.now() - startedAt,
    });

    console.error('[KiloBot] Error during bot run:', { botRequestId, errorName });

    const outOfCredits =
      error instanceof Error && 'statusCode' in error && error.statusCode === 402;

    await botPlatform.withAuthContext({
      platformIntegration,
      fn: () =>
        thread.post(
          outOfCredits
            ? 'Sorry, this account or organization has insufficient credits. Add credits in Kilo Code settings and try again.'
            : `Sorry, there was an error calling the AI service. Please try again in a moment. Reference: ${botRequestId}`
        ),
    });
    await discarded;

    return false;
  }
}

/**
 * The platform's own authorization for its attachment URLs, when it has one and
 * this message carries attachments. A failure to build it is not a reason to
 * drop the message's files: the caller then reads them through the adapter's
 * own fetch.
 */
async function resolveAttachmentUrlFetcher({
  botPlatform,
  platformIntegration,
  message,
}: {
  botPlatform: BotPlatform;
  platformIntegration: PlatformIntegration;
  message: Message;
}): Promise<((url: string) => Promise<Response>) | undefined> {
  if (message.attachments.length === 0) return undefined;

  try {
    return await botPlatform.createAttachmentUrlFetcher?.({ platformIntegration });
  } catch (error) {
    console.warn('[KiloBot] Falling back to the adapter attachment fetch:', error);
    captureException(error, {
      tags: { component: 'kilo-bot', op: 'create-attachment-url-fetcher' },
    });
    return undefined;
  }
}
