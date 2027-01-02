import { describe, expect, it } from '@jest/globals';
import type {
  ByokPrivateProviderConnection,
  ByokPrivateProviderDefinition,
} from '@kilocode/db/schema-types';
import {
  findPrivateProviderCredentialsChange,
  findPrivateProviderModelsUrlChange,
  getPrivateProviderOrigins,
  isOutsidePrivateProviderOrigins,
  privateProviderOriginChanged,
} from './private-provider-origin';

const model = { id: 'm', internal_id: 'm', context_length: 1, max_completion_tokens: 1 };

const BEDROCK: ByokPrivateProviderDefinition = {
  type: 'bedrock',
  credentials_type: 'aws_bedrock',
  name: 'Bedrock',
  region: 'us-east-1',
  models: [
    { ...model, id: 'claude', internal_id: 'claude', endpoint: 'runtime-messages' },
    { ...model, id: 'gpt', internal_id: 'gpt', endpoint: 'mantle-responses' },
  ],
};

const OPENAI: Extract<ByokPrivateProviderDefinition, { type: 'standard' }> = {
  type: 'standard',
  credentials_type: 'api_key',
  name: 'Gateway',
  base_url: 'https://llm.example.com/v1',
  api_kinds: ['chat_completions'],
  reasoning_format: 'reasoning-content',
  send_prompt_cache_key: false,
  send_max_completion_tokens: false,
  disable_url_suffix: false,
  models: [model],
};

const VERTEX: ByokPrivateProviderDefinition = {
  type: 'vertex',
  credentials_type: 'service_account',
  name: 'Vertex',
  project: 'my-project',
  location: 'global',
  models: [
    { ...model, endpoint: 'openapi-chat-and-generate-content' },
    { ...model, id: 'claude', internal_id: 'claude-x', endpoint: 'raw-predict-messages' },
  ],
};

describe('privateProviderOriginChanged', () => {
  it('compares scheme, host and port only', () => {
    expect(privateProviderOriginChanged('https://a.example/v1', 'https://a.example/v2')).toBe(
      false
    );
    expect(privateProviderOriginChanged('https://a.example/v1', 'https://b.example/v1')).toBe(true);
    expect(privateProviderOriginChanged('https://a.example/v1', 'http://a.example/v1')).toBe(true);
    expect(privateProviderOriginChanged('not a url', 'not a url')).toBe(true);
  });
});

describe('private provider origins', () => {
  it('are the hosts of every API root of the connection, whichever the models use', () => {
    expect([...getPrivateProviderOrigins(BEDROCK)].sort()).toEqual([
      'https://bedrock-mantle.us-east-1.api.aws',
      'https://bedrock-runtime.us-east-1.amazonaws.com',
    ]);
    expect([...getPrivateProviderOrigins(VERTEX)]).toEqual(['https://aiplatform.googleapis.com']);
    expect([...getPrivateProviderOrigins(OPENAI)]).toEqual(['https://llm.example.com']);
  });

  it('allows any stored host, and only those', () => {
    expect(
      isOutsidePrivateProviderOrigins(BEDROCK, 'https://bedrock-runtime.us-east-1.amazonaws.com/x')
    ).toBe(false);
    expect(isOutsidePrivateProviderOrigins(BEDROCK, 'https://attacker.example/v1')).toBe(true);
    expect(isOutsidePrivateProviderOrigins(BEDROCK, 'not a url')).toBe(true);
  });
});

describe('findPrivateProviderCredentialsChange', () => {
  it('keeps the credentials for changes on the same host and normalized path', () => {
    expect(
      findPrivateProviderCredentialsChange(OPENAI, {
        ...OPENAI,
        name: 'Renamed',
        base_url: 'https://llm.example.com/v1/?api-version=preview',
      })
    ).toBeNull();
    expect(
      findPrivateProviderCredentialsChange(OPENAI, {
        ...OPENAI,
        base_url: 'https://llm.example.com/v1',
      })
    ).toBeNull();
  });

  it('trims only the whitespace the URL parser trims before comparing paths', () => {
    for (const whitespace of ['\u00A0', '\u3000', '\uFEFF']) {
      const suffixed = { ...OPENAI, base_url: `https://llm.example.com/v1${whitespace}` };
      expect(findPrivateProviderCredentialsChange(OPENAI, suffixed)).toBe('host');
      expect(findPrivateProviderCredentialsChange(suffixed, OPENAI)).toBe('host');
    }
  });

  it('keeps the credentials for an unchanged base URL whose path has encoded separators', () => {
    const stored = { ...OPENAI, base_url: 'https://llm.example.com/v1%2fopenai' };
    expect(findPrivateProviderCredentialsChange(stored, { ...stored, name: 'Renamed' })).toBeNull();
    expect(
      findPrivateProviderCredentialsChange(stored, {
        ...stored,
        base_url: 'https://llm.example.com/v1%2fopenai?api-version=preview',
      })
    ).toBeNull();
    expect(
      findPrivateProviderCredentialsChange(stored, {
        ...stored,
        base_url: 'https://llm.example.com/v1%2fadmin',
      })
    ).toBe('host');
    expect(
      findPrivateProviderCredentialsChange(stored, {
        ...stored,
        base_url: 'https://llm.example.com/v1/openai',
      })
    ).toBe('host');
  });

  it('needs new credentials for another host, path, region or location', () => {
    expect(
      findPrivateProviderCredentialsChange(OPENAI, { ...OPENAI, base_url: 'https://evil.example' })
    ).toBe('host');
    expect(
      findPrivateProviderCredentialsChange(OPENAI, {
        ...OPENAI,
        base_url: 'https://llm.example.com/v2',
      })
    ).toBe('host');
    expect(
      findPrivateProviderCredentialsChange(OPENAI, {
        ...OPENAI,
        base_url: 'https://llm.example.com/v10',
      })
    ).toBe('host');
    expect(
      findPrivateProviderCredentialsChange(
        { ...OPENAI, base_url: 'https://llm.example.com' },
        { ...OPENAI, base_url: 'https://llm.example.com/subpath' }
      )
    ).toBe('host');
    expect(
      findPrivateProviderCredentialsChange(OPENAI, {
        ...OPENAI,
        base_url: 'https://llm.example.com/v1/../admin',
      })
    ).toBe('host');
    expect(
      findPrivateProviderCredentialsChange(OPENAI, {
        ...OPENAI,
        base_url: 'https://llm.example.com/v1/%2e%2e/admin',
      })
    ).toBe('host');
    expect(
      findPrivateProviderCredentialsChange(OPENAI, {
        ...OPENAI,
        base_url: 'https://llm.example.com/v1%2fadmin',
      })
    ).toBe('host');
    expect(
      findPrivateProviderCredentialsChange(OPENAI, {
        ...OPENAI,
        base_url: 'https://llm.example.com/v1%5cadmin',
      })
    ).toBe('host');
    expect(
      findPrivateProviderCredentialsChange(OPENAI, {
        ...OPENAI,
        base_url: 'https://llm.example.com\\v1\\..\\v1',
      })
    ).toBe('host');
    expect(
      findPrivateProviderCredentialsChange(OPENAI, {
        ...OPENAI,
        base_url: 'https://llm.example.com/v1/.\t./v1',
      })
    ).toBe('host');
    expect(findPrivateProviderCredentialsChange(BEDROCK, { ...BEDROCK, region: 'us-west-2' })).toBe(
      'host'
    );
    expect(
      findPrivateProviderCredentialsChange(VERTEX, { ...VERTEX, project: 'other-project' })
    ).toBe('host');
    expect(
      findPrivateProviderCredentialsChange(VERTEX, { ...VERTEX, location: 'us-central1' })
    ).toBe('host');
  });

  it('needs new credentials for another provider or credentials type', () => {
    expect(findPrivateProviderCredentialsChange(OPENAI, BEDROCK)).toBe('type');
    expect(
      findPrivateProviderCredentialsChange(OPENAI, { ...OPENAI, credentials_type: 'x-api-key' })
    ).toBe('credentials_type');
  });

  it('checks a connection without models, as the form builds it before it is complete', () => {
    const connection: ByokPrivateProviderConnection = {
      type: 'bedrock',
      credentials_type: 'aws_bedrock',
      region: 'us-east-1',
    };
    expect(findPrivateProviderCredentialsChange(BEDROCK, connection)).toBeNull();
    expect(
      findPrivateProviderCredentialsChange(BEDROCK, { ...connection, region: 'eu-west-1' })
    ).toBe('host');
  });
});

describe('findPrivateProviderModelsUrlChange', () => {
  const bedrockConnection: ByokPrivateProviderConnection = {
    type: 'bedrock',
    credentials_type: 'aws_bedrock',
    region: 'us-east-1',
  };

  it('lets the stored credentials list models on a stored host and path', () => {
    expect(
      findPrivateProviderModelsUrlChange(
        BEDROCK,
        bedrockConnection,
        'https://bedrock-mantle.us-east-1.api.aws/v1/models'
      )
    ).toBeNull();
    const openaiConnection = {
      type: 'standard',
      credentials_type: 'api_key',
      base_url: 'https://llm.example.com/v1/?api-version=preview',
      api_kinds: ['chat_completions'],
      reasoning_format: 'reasoning-content',
      send_prompt_cache_key: false,
      send_max_completion_tokens: false,
      disable_url_suffix: false,
    } satisfies ByokPrivateProviderConnection;
    expect(
      findPrivateProviderModelsUrlChange(
        OPENAI,
        openaiConnection,
        'https://llm.example.com/v1/models?page=2'
      )
    ).toBeNull();
  });

  it('refuses another path on the stored host model list', () => {
    const connection = {
      type: 'standard',
      credentials_type: 'api_key',
      base_url: 'https://llm.example.com/v1',
      api_kinds: ['chat_completions'],
      reasoning_format: 'reasoning-content',
      send_prompt_cache_key: false,
      send_max_completion_tokens: false,
      disable_url_suffix: false,
    } satisfies ByokPrivateProviderConnection;
    expect(
      findPrivateProviderModelsUrlChange(OPENAI, connection, 'https://llm.example.com/v2/models')
    ).toBe('host');
    expect(
      findPrivateProviderModelsUrlChange(OPENAI, connection, 'https://llm.example.com/v10/models')
    ).toBe('host');
    expect(
      findPrivateProviderModelsUrlChange(
        OPENAI,
        connection,
        'https://llm.example.com/v1/%2e%2e/admin/models'
      )
    ).toBe('host');
    expect(
      findPrivateProviderModelsUrlChange(
        OPENAI,
        connection,
        'https://llm.example.com/v1%2fadmin/models'
      )
    ).toBe('host');
    expect(
      findPrivateProviderModelsUrlChange(
        OPENAI,
        connection,
        'https://llm.example.com/v1%5cadmin/models'
      )
    ).toBe('host');
    expect(
      findPrivateProviderModelsUrlChange(
        OPENAI,
        connection,
        'https://llm.example.com\\v1\\models\\%2e%2e\\admin\\models'
      )
    ).toBe('host');
    expect(
      findPrivateProviderModelsUrlChange(
        OPENAI,
        connection,
        'https://llm.example.com\\v1\\..\\v1\\models'
      )
    ).toBe('host');
    expect(
      findPrivateProviderModelsUrlChange(
        OPENAI,
        connection,
        'https://llm.example.com/v1/%\t2e%\t2e/admin/models'
      )
    ).toBe('host');
    expect(
      findPrivateProviderModelsUrlChange(
        OPENAI,
        connection,
        'https://llm.example.com/v1/.\t./v1/models'
      )
    ).toBe('host');
    expect(
      findPrivateProviderModelsUrlChange(
        OPENAI,
        { ...connection, base_url: 'https://llm.example.com/v2' },
        'https://llm.example.com/v2/models'
      )
    ).toBe('host');
  });

  it('allows model URLs for an unchanged connection whose path has encoded separators', () => {
    const stored = { ...OPENAI, base_url: 'https://llm.example.com/v1%2fopenai' };
    const { name: _name, models: _models, ...connection } = stored;
    expect(
      findPrivateProviderModelsUrlChange(
        stored,
        connection,
        'https://llm.example.com/v1%2fopenai/models?page=2'
      )
    ).toBeNull();
    expect(
      findPrivateProviderModelsUrlChange(
        stored,
        { ...connection, base_url: 'https://llm.example.com/v1%2fadmin' },
        'https://llm.example.com/v1%2fadmin/models'
      )
    ).toBe('host');
    expect(
      findPrivateProviderModelsUrlChange(
        stored,
        connection,
        'https://llm.example.com/v1%2fopenai/../admin/models'
      )
    ).toBe('host');
    expect(
      findPrivateProviderModelsUrlChange(
        stored,
        connection,
        'https://llm.example.com/v1%2fadmin/models'
      )
    ).toBe('host');
  });

  it('requires the connection root, not only the models URL, to match the stored path', () => {
    const { name: _name, models: _models, ...connection } = OPENAI;
    expect(
      findPrivateProviderModelsUrlChange(
        OPENAI,
        { ...connection, base_url: 'https://llm.example.com/v1/sub' },
        'https://llm.example.com/v1/sub/models'
      )
    ).toBe('host');
  });

  it('refuses another host or credentials type', () => {
    expect(
      findPrivateProviderModelsUrlChange(
        BEDROCK,
        { ...bedrockConnection, region: 'eu-west-1' },
        'https://bedrock-mantle.eu-west-1.api.aws/v1/models'
      )
    ).toBe('host');
    expect(
      findPrivateProviderModelsUrlChange(
        BEDROCK,
        { ...bedrockConnection, credentials_type: 'api_key' },
        'https://bedrock-mantle.us-east-1.api.aws/v1/models'
      )
    ).toBe('credentials_type');
  });
});
