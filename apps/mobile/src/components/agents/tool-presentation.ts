/**
 * The built-in tool presentations shared by the transcript card, the detail
 * sheet body, and the run row icon. Aliases collapse onto the presentation
 * they render; every other id — including prototype-inherited names — falls
 * back to `'generic'`.
 */
export type BuiltInToolPresentationKind =
  | 'read'
  | 'edit'
  | 'write'
  | 'bash'
  | 'glob'
  | 'grep'
  | 'websearch'
  | 'list'
  | 'patch'
  | 'todo'
  | 'task'
  | 'suggest'
  | 'generic';

export function resolveToolPresentationKind(tool: string): BuiltInToolPresentationKind {
  switch (tool) {
    case 'read': {
      return 'read';
    }
    case 'edit': {
      return 'edit';
    }
    case 'write': {
      return 'write';
    }
    case 'bash': {
      return 'bash';
    }
    case 'glob': {
      return 'glob';
    }
    case 'grep': {
      return 'grep';
    }
    case 'websearch':
    case 'codesearch':
    case 'webfetch': {
      return 'websearch';
    }
    case 'list': {
      return 'list';
    }
    case 'patch':
    case 'apply_patch': {
      return 'patch';
    }
    case 'todoread':
    case 'todowrite': {
      return 'todo';
    }
    case 'task': {
      return 'task';
    }
    case 'suggest': {
      return 'suggest';
    }
    default: {
      return 'generic';
    }
  }
}
