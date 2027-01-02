// generated from request-identity-contract.json; do not edit by hand.

export const REQUEST_IDENTITY_HASH_OFFSET = 2166136261;
export const REQUEST_IDENTITY_HASH_PRIME = 16777619;
export const REQUEST_IDENTITY_HASH_ALT = 2654435769;
export const REQUEST_IDENTITY_HASH_MIX_ADDEND = 2246822507;
export const REQUEST_IDENTITY_WORD_HEX_WIDTH = 8;

export const REQUEST_IDENTITY_FIELD_ORDER = {
  request: ['system', 'tools', 'messages'],
  tool: ['name', 'description', 'parameters'],
  image: ['media', 'data'],
  call: ['id', 'name', 'arguments'],
  message: ['role', 'text', 'images', 'calls', 'callId', 'name'],
} as const;

export const REQUEST_IDENTITY_VECTORS = [
  {
    name: 'empty',
    request: {
      system: '',
      tools: [],
      messages: [],
    },
    digest: '4ab0f7b72003b343',
  },
  {
    name: 'canonical',
    request: {
      system: 'Be brief.',
      tools: [{ name: 'time', description: 'Current time', parameters: '{}' }],
      messages: [
        {
          role: 'user',
          text: 'Hi',
          images: [],
        },
        {
          role: 'toolCalls',
          calls: [{ id: 'c1', name: 'time', arguments: '{}' }],
        },
        {
          role: 'toolOutput',
          callId: 'c1',
          name: 'time',
          text: 'noon',
        },
      ],
    },
    digest: 'a2e4cec8fa2ef9a0',
  },
  {
    name: 'tools-images-calls',
    request: {
      system: 'Be brief.',
      tools: [
        { name: 'time', description: 'Current time', parameters: '{}' },
        { name: 'lookup', description: 'Look something up', parameters: '{"type":"object"}' },
      ],
      messages: [
        {
          role: 'user',
          text: 'Hi',
          images: [{ media: 'image/png', data: 'aGVsbG8=' }],
        },
        {
          role: 'toolCalls',
          calls: [
            { id: 'c1', name: 'time', arguments: '{}' },
            { id: 'c2', name: 'lookup', arguments: '{"query":"x"}' },
          ],
        },
        {
          role: 'toolOutput',
          callId: 'c1',
          name: 'time',
          text: 'noon',
        },
        {
          role: 'assistant',
          text: 'It is noon.',
          images: [{ media: 'image/jpeg', data: 'd29ybGQ=' }],
        },
      ],
    },
    digest: '3287aeb756164f8d',
  },
  {
    name: 'non-bmp-unicode',
    request: {
      system: 'Be brief. 🙂',
      tools: [],
      messages: [
        {
          role: 'user',
          text: 'Hello 👋🌍',
          images: [],
        },
        {
          role: 'assistant',
          text: 'Hi 🚀',
          images: [],
        },
      ],
    },
    digest: 'd810bce25f9acdf8',
  },
  {
    name: 'reordered-messages',
    request: {
      system: 'Be brief.',
      tools: [{ name: 'time', description: 'Current time', parameters: '{}' }],
      messages: [
        {
          role: 'toolCalls',
          calls: [{ id: 'c1', name: 'time', arguments: '{}' }],
        },
        {
          role: 'user',
          text: 'Hi',
          images: [],
        },
        {
          role: 'toolOutput',
          callId: 'c1',
          name: 'time',
          text: 'noon',
        },
      ],
    },
    digest: 'e8a627e83b901d8c',
  },
  {
    name: 'mutated-system',
    request: {
      system: 'Be brief!',
      tools: [{ name: 'time', description: 'Current time', parameters: '{}' }],
      messages: [
        {
          role: 'user',
          text: 'Hi',
          images: [],
        },
        {
          role: 'toolCalls',
          calls: [{ id: 'c1', name: 'time', arguments: '{}' }],
        },
        {
          role: 'toolOutput',
          callId: 'c1',
          name: 'time',
          text: 'noon',
        },
      ],
    },
    digest: 'dd60edbb52b61b99',
  },
  {
    name: 'mutated-tool-parameters',
    request: {
      system: 'Be brief.',
      tools: [{ name: 'time', description: 'Current time', parameters: '{"x":1}' }],
      messages: [
        {
          role: 'user',
          text: 'Hi',
          images: [],
        },
        {
          role: 'toolCalls',
          calls: [{ id: 'c1', name: 'time', arguments: '{}' }],
        },
        {
          role: 'toolOutput',
          callId: 'c1',
          name: 'time',
          text: 'noon',
        },
      ],
    },
    digest: '9fc1598a8ea5af53',
  },
  {
    name: 'mutated-message-text',
    request: {
      system: 'Be brief.',
      tools: [{ name: 'time', description: 'Current time', parameters: '{}' }],
      messages: [
        {
          role: 'user',
          text: 'Hi!',
          images: [],
        },
        {
          role: 'toolCalls',
          calls: [{ id: 'c1', name: 'time', arguments: '{}' }],
        },
        {
          role: 'toolOutput',
          callId: 'c1',
          name: 'time',
          text: 'noon',
        },
      ],
    },
    digest: 'fb455d0a10755043',
  },
] as const;
