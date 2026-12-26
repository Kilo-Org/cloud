/**
 * Workspace-folder vocabulary shared by browser and server code.
 *
 * Kept free of runtime imports so client bundles can import it without pulling
 * in the database schema modules.
 */

export const WorkspaceFolderColor = {
  Default: 'default',
  Red: 'red',
  Orange: 'orange',
  Yellow: 'yellow',
  Green: 'green',
  Teal: 'teal',
  Blue: 'blue',
  Purple: 'purple',
} as const;

export type WorkspaceFolderColor = (typeof WorkspaceFolderColor)[keyof typeof WorkspaceFolderColor];

export const WorkspaceFolderKind = {
  Manual: 'manual',
  Smart: 'smart',
} as const;

export type WorkspaceFolderKind = (typeof WorkspaceFolderKind)[keyof typeof WorkspaceFolderKind];

export const SmartFolderPreset = {
  NeedsYou: 'needs_you',
  InReview: 'in_review',
  Done: 'done',
} as const;

export type SmartFolderPreset = (typeof SmartFolderPreset)[keyof typeof SmartFolderPreset];

export const WorkspaceSortMode = {
  Manual: 'manual',
  Created: 'created',
  Activity: 'activity',
} as const;

export type WorkspaceSortMode = (typeof WorkspaceSortMode)[keyof typeof WorkspaceSortMode];
