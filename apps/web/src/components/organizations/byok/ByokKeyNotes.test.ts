import { describe, expect, it } from '@jest/globals';
import { createElement, type ComponentProps } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { ByokKeyNotes } from './ByokKeyNotes';

jest.mock('@/components/shared/usePreferredModels', () => ({ usePreferredModels: () => [] }));

function renderNotes(props: Partial<ComponentProps<typeof ByokKeyNotes>>) {
  return renderToStaticMarkup(
    createElement(ByokKeyNotes, {
      providerId: 'opencode-go',
      models: [{ id: 'opencode-go/glm-5.2', name: 'GLM-5.2', costTracking: false }],
      catalogMode: false,
      catalogModeOffered: true,
      canChangeCatalogMode: true,
      isOrganizationKey: true,
      isEditing: false,
      ...props,
    })
  ).replace(/<[^>]+>/g, '');
}

describe('ByokKeyNotes', () => {
  it('says organization restrictions apply only in catalog mode', () => {
    expect(renderNotes({ catalogMode: true })).toContain('provider restrictions apply.');
    expect(renderNotes({ catalogMode: false })).toContain('provider restrictions do not apply');
  });

  it('requires the provider prefix only outside catalog mode', () => {
    expect(renderNotes({ catalogMode: false })).toContain('You must use a model with the');
    expect(renderNotes({ catalogMode: true })).not.toContain('You must use a model with the');
  });

  it('sends roles that cannot choose the mode to an owner or admin', () => {
    const hint = 'Owners and admins can switch this key';
    expect(renderNotes({ canChangeCatalogMode: false })).toContain(hint);
    expect(renderNotes({})).not.toContain(hint);
  });

  it.each(['azure', 'bedrock', 'vertex'])('describes the JSON credentials of %s', providerId => {
    expect(renderNotes({ providerId })).toContain('JSON');
  });
});
