import {
  AzureCredentialsSchema,
  BedrockCredentialsSchema,
  DirectUserByokInferenceProviderIdSchema,
  GatewayUserByokProviderIdSchema,
  canonicalInferenceProviderId,
  compileProviderPreferences,
  filterAllowedInferenceProviders,
  getRequestIgnoredVercelProviderIds,
  getVercelUserByokProviderIdForEndpoint,
  isGatewayUserByokProviderId,
  isVercelUserByokProviderAllowed,
  UserByokProviderIdSchema,
  UserByokTestModels,
  normalizeInferenceProviderIds,
  normalizeVercelInferenceProviderIdForRouting,
  openRouterToVercelInferenceProviderId,
  OpenRouterInferenceProviderIdSchema,
  VercelInferenceProviderIdSchema,
  VercelNonUserByokInferenceProviderIdSchema,
  VercelUserByokInferenceProviderIdSchema,
} from './inference-provider-id';

describe('AzureCredentialsSchema', () => {
  test('accepts Azure credentials with optional model mappings', () => {
    const credentials = {
      apiKey: 'azure-api-key',
      resourceName: 'example-resource',
      modelMappings: [
        {
          gatewayModelSlug: 'openai/gpt-5.4-nano',
          customModelId: 'custom-gpt-5.4-nano',
        },
      ],
    };

    expect(AzureCredentialsSchema.parse(credentials)).toEqual(credentials);
  });

  test.each([
    null,
    'azure-api-key',
    {},
    { apiKey: 'azure-api-key' },
    { resourceName: 'example-resource' },
    { apiKey: '', resourceName: 'example-resource' },
    { apiKey: 'azure-api-key', resourceName: '' },
    {
      apiKey: 'azure-api-key',
      resourceName: 'example-resource',
      modelMappings: [{ gatewayModelSlug: 'openai/gpt-5.4-nano' }],
    },
  ])('rejects incomplete or invalid Azure credentials: %j', credentials => {
    expect(AzureCredentialsSchema.safeParse(credentials).success).toBe(false);
  });
});

describe('BedrockCredentialsSchema', () => {
  test.each([
    { accessKeyId: 'AKIAEXAMPLE', secretAccessKey: 'secret', region: 'us-east-1' },
    { apiKey: 'bedrock-api-key', region: 'eu-west-1' },
  ])('accepts Bedrock credentials: %j', credentials => {
    expect(BedrockCredentialsSchema.parse(credentials)).toEqual(credentials);
  });

  test.each([
    null,
    'bedrock-api-key',
    {},
    { region: 'us-east-1' },
    { apiKey: 'bedrock-api-key' },
    { apiKey: '', region: 'us-east-1' },
    { apiKey: '   ', region: 'us-east-1' },
    { apiKey: 123, region: 'us-east-1' },
    { apiKey: 'bedrock-api-key', region: '' },
    { apiKey: 'bedrock-api-key', region: '   ' },
    { apiKey: 'bedrock-api-key', region: 123 },
    { apiKey: 'bedrock-api-key', region: 'us-east-1', accessKeyId: 'AKIAEXAMPLE' },
    { apiKey: 'bedrock-api-key', region: 'us-east-1', secretAccessKey: 'secret' },
    {
      apiKey: 'bedrock-api-key',
      region: 'us-east-1',
      accessKeyId: 'AKIAEXAMPLE',
      secretAccessKey: 'secret',
    },
    { accessKeyId: 'AKIAEXAMPLE', region: 'us-east-1' },
  ])('rejects incomplete, invalid, or mixed credentials: %j', credentials => {
    expect(BedrockCredentialsSchema.safeParse(credentials).success).toBe(false);
  });
});

describe('inference provider ids', () => {
  test('keeps Vercel-only Meituan in the shared provider registry', () => {
    expect(VercelNonUserByokInferenceProviderIdSchema.parse('meituan')).toBe('meituan');
    expect(VercelInferenceProviderIdSchema.safeParse('longcat').success).toBe(false);
    expect(OpenRouterInferenceProviderIdSchema.safeParse('longcat').success).toBe(false);
    expect(OpenRouterInferenceProviderIdSchema.parse('meituan')).toBe('meituan');
    expect(UserByokProviderIdSchema.safeParse('meituan').success).toBe(false);
    expect(openRouterToVercelInferenceProviderId('meituan')).toBe('meituan');
    expect(normalizeVercelInferenceProviderIdForRouting('meituan')).toBe('meituan');
  });

  test('direct BYOK provider ids do not overlap with OpenRouter provider ids', () => {
    const overlappingProviderIds = DirectUserByokInferenceProviderIdSchema.options.filter(
      providerId => OpenRouterInferenceProviderIdSchema.safeParse(providerId).success
    );

    expect(overlappingProviderIds).toEqual([]);
  });

  test('direct BYOK provider ids do not overlap with known Vercel provider ids', () => {
    const overlappingProviderIds = DirectUserByokInferenceProviderIdSchema.options.filter(
      providerId => VercelInferenceProviderIdSchema.safeParse(providerId).success
    );

    expect(overlappingProviderIds).toEqual([]);
  });

  test('gateway BYOK provider ids do not overlap with other BYOK or inference provider ids', () => {
    const overlappingProviderIds = GatewayUserByokProviderIdSchema.options.filter(
      providerId =>
        OpenRouterInferenceProviderIdSchema.safeParse(providerId).success ||
        VercelInferenceProviderIdSchema.safeParse(providerId).success ||
        DirectUserByokInferenceProviderIdSchema.safeParse(providerId).success
    );

    expect(overlappingProviderIds).toEqual([]);
  });

  test('accepts gateway keys as user BYOK providers', () => {
    expect(UserByokProviderIdSchema.parse('openrouter')).toBe('openrouter');
    expect(UserByokProviderIdSchema.parse('vercel-ai-gateway')).toBe('vercel-ai-gateway');
    expect(isGatewayUserByokProviderId('openrouter')).toBe(true);
    expect(isGatewayUserByokProviderId('anthropic')).toBe(false);
  });

  test('keeps perplexity as an OpenRouter and Vercel provider but not as a user BYOK provider', () => {
    expect(OpenRouterInferenceProviderIdSchema.parse('perplexity')).toBe('perplexity');
    expect(VercelNonUserByokInferenceProviderIdSchema.parse('perplexity')).toBe('perplexity');
    expect(UserByokProviderIdSchema.safeParse('perplexity').success).toBe(false);
  });

  test('maps the OpenRouter Claude AWS provider to its Vercel provider id', () => {
    expect(openRouterToVercelInferenceProviderId('claude-on-aws')).toBe('claudeaws');
  });

  test('maps the OpenRouter Pareto Inference provider to its Vercel provider id', () => {
    expect(OpenRouterInferenceProviderIdSchema.parse('pareto-inference')).toBe('pareto-inference');
    expect(VercelNonUserByokInferenceProviderIdSchema.parse('pareto')).toBe('pareto');
    expect(openRouterToVercelInferenceProviderId('pareto-inference')).toBe('pareto');
  });

  test('maps the OpenRouter Particle AI provider to its Vercel provider id', () => {
    expect(OpenRouterInferenceProviderIdSchema.parse('particle-ai')).toBe('particle-ai');
    expect(VercelNonUserByokInferenceProviderIdSchema.parse('particle')).toBe('particle');
    expect(openRouterToVercelInferenceProviderId('particle-ai')).toBe('particle');
  });

  test('maps the OpenRouter TypeSafe provider to its Vercel provider id', () => {
    expect(OpenRouterInferenceProviderIdSchema.parse('typesafe')).toBe('typesafe');
    expect(VercelNonUserByokInferenceProviderIdSchema.parse('typesafe-ai')).toBe('typesafe-ai');
    expect(openRouterToVercelInferenceProviderId('typesafe')).toBe('typesafe-ai');
  });

  test('preserves provider ids that are not in the known provider registry', () => {
    expect(openRouterToVercelInferenceProviderId('future-provider')).toBe('future-provider');
    expect(normalizeVercelInferenceProviderIdForRouting('future-provider')).toBe('future-provider');
  });

  test('promotes Vertex to a user BYOK provider', () => {
    expect(VercelUserByokInferenceProviderIdSchema.safeParse('vertex').success).toBe(true);
    expect(VercelNonUserByokInferenceProviderIdSchema.safeParse('vertex').success).toBe(false);
    expect(openRouterToVercelInferenceProviderId('google-vertex')).toBe('vertex');
  });

  test('promotes Cohere to a user BYOK provider with a Vercel-supported test model', () => {
    expect(UserByokProviderIdSchema.parse('cohere')).toBe('cohere');
    expect(VercelUserByokInferenceProviderIdSchema.safeParse('cohere').success).toBe(true);
    expect(VercelNonUserByokInferenceProviderIdSchema.safeParse('cohere').success).toBe(false);
    expect(getVercelUserByokProviderIdForEndpoint('cohere')).toBe('cohere');
    expect(openRouterToVercelInferenceProviderId('cohere')).toBe('cohere');
    expect(UserByokTestModels.cohere).toBe('cohere/command-a');
  });

  test('promotes Azure to a user BYOK provider', () => {
    expect(VercelUserByokInferenceProviderIdSchema.safeParse('azure').success).toBe(true);
    expect(VercelNonUserByokInferenceProviderIdSchema.safeParse('azure').success).toBe(false);
    expect(getVercelUserByokProviderIdForEndpoint('azure')).toBe('azure');
  });

  test('uses the Vertex user key for Vertex Anthropic endpoints', () => {
    expect(normalizeVercelInferenceProviderIdForRouting('vertexAnthropic')).toBe('vertex');
    expect(getVercelUserByokProviderIdForEndpoint('vertexAnthropic')).toBe('vertex');
    expect(getVercelUserByokProviderIdForEndpoint('vertex')).toBe('vertex');
    expect(getVercelUserByokProviderIdForEndpoint('unsupported')).toBeUndefined();
    expect(openRouterToVercelInferenceProviderId('vertexAnthropic')).toBe('vertex');
  });

  test('lowercases allow-list entries', () => {
    expect(normalizeInferenceProviderIds(['OpenAI'])).toEqual(['openai']);
  });

  test('reduces an allow-list entry naming a model to its provider slug', () => {
    expect(normalizeInferenceProviderIds(['openai/gpt-4o'])).toEqual(['openai']);
  });

  test('trims allow-list entries', () => {
    expect(normalizeInferenceProviderIds([' openai ', '\tanthropic'])).toEqual([
      'openai',
      'anthropic',
    ]);
  });

  test('drops allow-list entries that name no provider', () => {
    expect(normalizeInferenceProviderIds(['openai', '', '   ', 'anthropic', '/gpt-4o'])).toEqual([
      'openai',
      'anthropic',
    ]);
  });

  test('keeps the first occurrence of an allow-list entry that differs only in case', () => {
    expect(normalizeInferenceProviderIds(['OpenAI', 'openai', 'OPENAI/gpt-4o'])).toEqual([
      'openai',
    ]);
    expect(normalizeInferenceProviderIds(['Anthropic', 'openai', 'anthropic'])).toEqual([
      'anthropic',
      'openai',
    ]);
  });
});

describe('isVercelUserByokProviderAllowed', () => {
  test('admits every key when the policy does not restrict providers', () => {
    expect(isVercelUserByokProviderAllowed('bedrock', undefined)).toBe(true);
  });

  test('matches keys against OpenRouter provider slugs', () => {
    const allowed = new Set(['amazon-bedrock', 'google-vertex', 'z-ai', 'mistral']);
    expect(isVercelUserByokProviderAllowed('bedrock', allowed)).toBe(true);
    expect(isVercelUserByokProviderAllowed('vertex', allowed)).toBe(true);
    expect(isVercelUserByokProviderAllowed('zai', allowed)).toBe(true);
    expect(isVercelUserByokProviderAllowed('anthropic', allowed)).toBe(false);
    expect(isVercelUserByokProviderAllowed('moonshotai', new Set())).toBe(false);
  });

  test('every Vercel provider key can be named on the provider policy screen', () => {
    for (const providerId of VercelUserByokInferenceProviderIdSchema.options) {
      expect([providerId, isVercelUserByokProviderAllowed(providerId, new Set())]).toEqual([
        providerId,
        false,
      ]);
    }
  });

  test('applies the organization provider allow-list to Cohere keys', () => {
    expect(isVercelUserByokProviderAllowed('cohere', new Set(['cohere']))).toBe(true);
    expect(isVercelUserByokProviderAllowed('cohere', new Set(['anthropic']))).toBe(false);
  });

  test('does not restrict direct BYOK or gateway keys', () => {
    expect(isVercelUserByokProviderAllowed('synthetic', new Set())).toBe(true);
    expect(isVercelUserByokProviderAllowed('openrouter', new Set())).toBe(true);
  });
});

describe('canonical provider preference matching', () => {
  test('treats an absent or empty only list as no restriction', () => {
    for (const preferences of [undefined, {}, { only: [] }]) {
      const matcher = compileProviderPreferences(preferences);
      expect(matcher.allows('openai')).toBe(true);
      expect(matcher.allows('amazon-bedrock')).toBe(true);
      expect(matcher.allows('bedrock')).toBe(true);
    }
  });

  test('matches case, whitespace, model-shaped entries, and aliases symmetrically', () => {
    expect(canonicalInferenceProviderId(' Amazon-Bedrock/fp8 ')).toBe('bedrock');
    expect(canonicalInferenceProviderId(' BEDROCK ')).toBe('bedrock');
    expect(canonicalInferenceProviderId(' TYPESAFE ')).toBe('typesafe-ai');
    expect(canonicalInferenceProviderId('vertexAnthropic')).toBe('vertex');
    expect(canonicalInferenceProviderId(' GOOGLE-VERTEX ')).toBe('vertex');

    const onlyVercel = compileProviderPreferences({ only: ['bedrock'] });
    expect(onlyVercel.allows('amazon-bedrock')).toBe(true);
    const onlyOpenRouter = compileProviderPreferences({ only: ['amazon-bedrock'] });
    expect(onlyOpenRouter.allows('bedrock')).toBe(true);
    expect(onlyOpenRouter.allows(' BEDROCK ')).toBe(true);
  });

  test('ignore wins over only and endpoint-scoped ignores leave the provider eligible', () => {
    const matcher = compileProviderPreferences({
      only: ['amazon-bedrock', 'openai'],
      ignore: ['bedrock', 'openai/turbo'],
    });
    expect(matcher.allows('amazon-bedrock')).toBe(false);
    expect(matcher.allows('openai')).toBe(true);
  });

  test('filters provider ids in input order while preserving declared strings', () => {
    const providers = ['OpenAI', 'Amazon-Bedrock', 'google-vertex', 'azure'];
    expect(
      filterAllowedInferenceProviders(
        providers,
        { only: ['bedrock', 'openai', 'vertex'], ignore: ['azure'] },
        { ignore: ['openai/turbo'] }
      )
    ).toEqual(['OpenAI', 'Amazon-Bedrock', 'google-vertex']);
  });

  test('translates whole-provider ignores to Vercel ids and drops endpoint ignores', () => {
    expect(
      getRequestIgnoredVercelProviderIds({ ignore: [' Google-Vertex ', 'openai/turbo'] })
    ).toEqual(new Set(['vertex']));
  });
});
