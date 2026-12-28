import { describe, expect, test } from '@jest/globals';
import {
  listModelsDevPlaceholders,
  prefillModelsDevPlaceholders,
} from './private-provider-models-dev-placeholders';

const AZURE = 'https://${AZURE_RESOURCE_NAME}.openai.azure.com/openai/v1';
/** A name used twice, as in a regional host and path. */
const REGIONAL = 'https://${REGION}.example.com/v1/${ACCOUNT}/${REGION}';

function prefill(templates: string[], formBaseUrls: string[]) {
  return prefillModelsDevPlaceholders(
    listModelsDevPlaceholders(templates),
    templates,
    formBaseUrls
  );
}

describe('listModelsDevPlaceholders', () => {
  test('lists each name once, in order of first appearance', () => {
    expect(listModelsDevPlaceholders([REGIONAL, AZURE, undefined])).toEqual([
      { name: 'REGION' },
      { name: 'ACCOUNT' },
      { name: 'AZURE_RESOURCE_NAME' },
    ]);
  });
});

describe('prefillModelsDevPlaceholders', () => {
  test('takes the Azure resource name from the form', () => {
    expect(prefill([AZURE], ['https://acme.openai.azure.com/openai/v1'])).toEqual({
      AZURE_RESOURCE_NAME: 'acme',
    });
  });

  test('takes a name used twice in one URL', () => {
    expect(prefill([REGIONAL], ['https://eu.example.com/v1/team/eu'])).toEqual({
      REGION: 'eu',
      ACCOUNT: 'team',
    });
  });

  test('ignores a URL that gives a repeated name two values', () => {
    expect(prefill([REGIONAL], ['https://eu.example.com/v1/team/us'])).toEqual({
      REGION: '',
      ACCOUNT: '',
    });
  });

  test('leaves names empty without a match', () => {
    expect(prefill([AZURE], ['https://gateway.example.com/v1', ''])).toEqual({
      AZURE_RESOURCE_NAME: '',
    });
  });

  test('takes the first match when the form URLs disagree', () => {
    expect(
      prefill(
        [AZURE],
        ['https://first.openai.azure.com/openai/v1', 'https://second.openai.azure.com/openai/v1']
      )
    ).toEqual({ AZURE_RESOURCE_NAME: 'first' });
  });

  test('does not let a placeholder span path, query or fragment characters', () => {
    expect(prefill([AZURE], ['https://a/b.openai.azure.com/openai/v1'])).toEqual({
      AZURE_RESOURCE_NAME: '',
    });
    expect(prefill([AZURE], ['https://.openai.azure.com/openai/v1'])).toEqual({
      AZURE_RESOURCE_NAME: '',
    });
  });

  test('escapes the rest of the template', () => {
    expect(prefill(['https://a.${NAME}.example.com/v1'], ['https://aXfooXexampleXcom/v1'])).toEqual(
      { NAME: '' }
    );
  });
});
