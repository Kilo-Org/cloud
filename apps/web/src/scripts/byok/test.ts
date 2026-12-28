import 'dotenv/config';
import OpenAI from 'openai';
import { VERCEL_AI_GATEWAY } from '@kilocode/web-shared/lib/ai-gateway/providers/definitions/vercel';
import { resolveProviderApiKey } from '@kilocode/web-shared/lib/ai-gateway/providers/definitions/gateway-provider';
import type { ChatCompletionCreateParamsStreaming } from 'openai/resources/chat/completions';
import type { ScriptOutcome } from '@/scripts/lib/script-outcome';

type GatewayChatCompletionCreateParamsStreaming = ChatCompletionCreateParamsStreaming & {
  providerOptions: {
    gateway: {
      only: string[];
      byok: {
        anthropic: { apiKey: string }[];
      };
    };
  };
};

async function main(): Promise<ScriptOutcome | void> {
  // Get API key from command-line argument or environment variable
  const anthropicApiKey = process.argv[2];

  if (!anthropicApiKey) {
    console.error(
      'Error: Anthropic API key is required.\n' +
        'Provide it as a command-line argument or set ANTHROPIC_API_KEY environment variable.\n' +
        'Usage: npx tsx src/scripts/byok/test.ts <api-key>'
    );
    return { exitCode: 1 };
  }

  const openai = new OpenAI({
    apiKey: await resolveProviderApiKey(VERCEL_AI_GATEWAY.apiKey),
    baseURL: VERCEL_AI_GATEWAY.apiUrl,
  });

  const request: GatewayChatCompletionCreateParamsStreaming = {
    model: 'anthropic/claude-sonnet-4.5',
    messages: [
      {
        role: 'user',
        content: 'Say hello as a pirate',
      },
    ],
    stream: true,
    providerOptions: {
      gateway: {
        only: ['anthropic'],
        byok: {
          anthropic: [
            {
              apiKey: anthropicApiKey,
            },
          ],
        },
      },
    },
  };

  const stream = await openai.chat.completions.create(request);

  for await (const chunk of stream) {
    const content = chunk.choices[0]?.delta?.content;
    if (content) {
      process.stdout.write(content);
    } else {
      console.log('chunk', JSON.stringify(chunk, null, 2));
    }
  }
}

export async function run(): Promise<ScriptOutcome | void> {
  return main();
}
