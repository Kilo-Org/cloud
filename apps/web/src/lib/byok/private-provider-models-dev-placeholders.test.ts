import { describe, expect, test } from '@jest/globals';
import {
  listModelsDevPlaceholders,
  prefillModelsDevPlaceholders,
} from './private-provider-models-dev-placeholders';

const VERTEX =
  'https://${GOOGLE_VERTEX_ENDPOINT}/v1/projects/${GOOGLE_VERTEX_PROJECT}/locations/${GOOGLE_VERTEX_LOCATION}';
const VERTEX_MISTRAL =
  'https://${GOOGLE_VERTEX_MISTRAL_LOCATION}-aiplatform.googleapis.com/v1/projects/${GOOGLE_VERTEX_PROJECT}/locations/${GOOGLE_VERTEX_MISTRAL_LOCATION}';

function prefill(templates: string[], formBaseUrls: string[]) {
  return prefillModelsDevPlaceholders(
    listModelsDevPlaceholders(templates),
    templates,
    formBaseUrls
  );
}

describe('prefillModelsDevPlaceholders', () => {
  test('takes the Vertex project and location from the form', () => {
    expect(
      prefill(
        [VERTEX],
        ['https://aiplatform.googleapis.com/v1/projects/my-project/locations/europe-west4']
      )
    ).toEqual({
      GOOGLE_VERTEX_ENDPOINT: 'aiplatform.googleapis.com',
      GOOGLE_VERTEX_PROJECT: 'my-project',
      GOOGLE_VERTEX_LOCATION: 'europe-west4',
    });
  });

  test('takes the Bedrock region from the host', () => {
    expect(
      prefill(
        ['https://bedrock-runtime.${AWS_REGION}.amazonaws.com/openai/v1'],
        ['https://bedrock-runtime.eu-west-1.amazonaws.com/openai/v1']
      )
    ).toEqual({ AWS_REGION: 'eu-west-1' });
  });

  test('takes the Mistral regional host, a name used twice in one URL', () => {
    expect(
      prefill(
        [VERTEX_MISTRAL],
        ['https://europe-west4-aiplatform.googleapis.com/v1/projects/p/locations/europe-west4']
      )
    ).toEqual({ GOOGLE_VERTEX_MISTRAL_LOCATION: 'europe-west4', GOOGLE_VERTEX_PROJECT: 'p' });
  });

  test('ignores a URL that gives a repeated name two values', () => {
    expect(
      prefill(
        [VERTEX_MISTRAL],
        ['https://us-east5-aiplatform.googleapis.com/v1/projects/p/locations/europe-west4']
      )
    ).toEqual({ GOOGLE_VERTEX_MISTRAL_LOCATION: 'us-central1', GOOGLE_VERTEX_PROJECT: '' });
  });

  test('falls back to the defaults without a match', () => {
    expect(
      prefill(
        ['https://bedrock-runtime.${AWS_REGION}.amazonaws.com/openai/v1'],
        ['https://gateway.example.com/v1', '']
      )
    ).toEqual({ AWS_REGION: 'us-east-1' });
    expect(prefill([VERTEX], [])).toEqual({
      GOOGLE_VERTEX_ENDPOINT: 'aiplatform.googleapis.com',
      GOOGLE_VERTEX_PROJECT: '',
      GOOGLE_VERTEX_LOCATION: 'global',
    });
  });

  test('takes the first match when the form URLs disagree', () => {
    expect(
      prefill(
        ['https://bedrock-runtime.${AWS_REGION}.amazonaws.com/openai/v1'],
        [
          'https://bedrock-runtime.eu-west-1.amazonaws.com/openai/v1',
          'https://bedrock-runtime.us-west-2.amazonaws.com/openai/v1',
        ]
      )
    ).toEqual({ AWS_REGION: 'eu-west-1' });
  });

  test('does not let a placeholder span path, query or fragment characters', () => {
    const template = 'https://bedrock-runtime.${AWS_REGION}.amazonaws.com/openai/v1';
    expect(prefill([template], ['https://bedrock-runtime.eu/x.amazonaws.com/openai/v1'])).toEqual({
      AWS_REGION: 'us-east-1',
    });
    expect(prefill([template], ['https://bedrock-runtime..amazonaws.com/openai/v1'])).toEqual({
      AWS_REGION: 'us-east-1',
    });
  });

  test('escapes the rest of the template', () => {
    expect(prefill(['https://a.${NAME}.example.com/v1'], ['https://aXfooXexampleXcom/v1'])).toEqual(
      {
        NAME: '',
      }
    );
  });

  test('takes values from the first template that matches', () => {
    expect(
      prefill(
        [VERTEX, VERTEX_MISTRAL],
        ['https://us-central1-aiplatform.googleapis.com/v1/projects/p/locations/us-central1']
      )
    ).toMatchObject({
      GOOGLE_VERTEX_ENDPOINT: 'us-central1-aiplatform.googleapis.com',
      GOOGLE_VERTEX_LOCATION: 'us-central1',
      GOOGLE_VERTEX_MISTRAL_LOCATION: 'us-central1',
      GOOGLE_VERTEX_PROJECT: 'p',
    });
  });
});
