import { describe, expect, it, jest } from '@jest/globals';
import type * as WorkspaceFoldersModule from './workspace-folders';
import {
  SmartFolderPreset,
  WorkspaceFolderColor,
  WorkspaceFolderKind,
  WorkspaceSortMode,
} from '@kilocode/db/workspace-folder-constants';

describe('cloud-agent workspace folder schemas', () => {
  it('loads without evaluating the schema-types module and matches canonical constants', async () => {
    let workspaceFolders: typeof WorkspaceFoldersModule | undefined;

    await expect(
      jest.isolateModulesAsync(async () => {
        jest.doMock('@kilocode/db/schema-types', () => {
          throw new Error('@kilocode/db/schema-types must not be evaluated');
        });
        try {
          workspaceFolders = await import('./workspace-folders');
        } finally {
          jest.dontMock('@kilocode/db/schema-types');
        }
      })
    ).resolves.toBeUndefined();

    expect(workspaceFolders).toBeDefined();
    expect([...workspaceFolders!.workspaceFolderColorSchema.options]).toEqual(
      Object.values(WorkspaceFolderColor)
    );
    expect([...workspaceFolders!.workspaceFolderKindSchema.options]).toEqual(
      Object.values(WorkspaceFolderKind)
    );
    expect([...workspaceFolders!.smartFolderPresetSchema.options]).toEqual(
      Object.values(SmartFolderPreset)
    );
    expect([...workspaceFolders!.workspaceFolderSortModeSchema.options]).toEqual(
      Object.values(WorkspaceSortMode)
    );
  });
});
