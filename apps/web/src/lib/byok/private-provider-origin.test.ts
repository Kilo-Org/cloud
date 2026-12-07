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
    { ...model, id: 'claude', internal_id: 'claude', endpoint: 'runtime-anthropic' },
    { ...model, id: 'gpt', internal_id: 'gpt', endpoint: 'mantle-openai' },
  ],
};

const OPENAI: Extract<ByokPrivateProviderDefinition, { type: 'openai-compatible' }> = {
  type: 'openai-compatible',
  credentials_type: 'api_key',
  name: 'Gateway',
  base_url: 'https://llm.example.com/v1',
  api_kinds: ['chat_completions'],
  client_api: 'chat_completions',
  reasoning_format: 'reasoning-content',
  send_prompt_cache_key: false,
  models: [model],
};

const VERTEX: ByokPrivateProviderDefinition = {
  type: 'vertex',
  credentials_type: 'service_account',
  name: 'Vertex',
  project: 'my-project',
  location: 'global',
  models: [
    { ...model, family: 'gemini' },
    { ...model, id: 'claude', internal_id: 'claude-x', family: 'claude' },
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
  it('keeps the credentials for changes on the same hosts', () => {
    expect(
      findPrivateProviderCredentialsChange(OPENAI, {
        ...OPENAI,
        name: 'Renamed',
        base_url: 'https://llm.example.com/v2',
      })
    ).toBeNull();
    expect(
      findPrivateProviderCredentialsChange(VERTEX, { ...VERTEX, project: 'other-project' })
    ).toBeNull();
  });

  it('needs new credentials for another host, region or location', () => {
    expect(
      findPrivateProviderCredentialsChange(OPENAI, { ...OPENAI, base_url: 'https://evil.example' })
    ).toBe('host');
    expect(findPrivateProviderCredentialsChange(BEDROCK, { ...BEDROCK, region: 'us-west-2' })).toBe(
      'host'
    );
    expect(
      findPrivateProviderCredentialsChange(VERTEX, { ...VERTEX, location: 'us-central1' })
    ).toBe('host');
  });

  it('needs new credentials for another provider or credentials type', () => {
    expect(
      findPrivateProviderCredentialsChange(OPENAI, {
        ...OPENAI,
        type: 'azure',
        credentials_type: 'api_key',
      })
    ).toBe('type');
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

  it('lets the stored credentials list models on a stored host', () => {
    expect(
      findPrivateProviderModelsUrlChange(
        BEDROCK,
        bedrockConnection,
        'https://bedrock-mantle.us-east-1.api.aws/v1/models'
      )
    ).toBeNull();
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
