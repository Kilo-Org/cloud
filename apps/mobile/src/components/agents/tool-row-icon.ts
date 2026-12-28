import {
  BookOpen,
  Cpu,
  Eye,
  FileDiff,
  FilePlus,
  FileSearch,
  FolderOpen,
  Globe,
  ListTodo,
  type LucideIcon,
  Pencil,
  Plug,
  Search,
  Sparkles,
  Terminal,
} from '@/components/ui/icons';

import { resolveToolPresentationKind } from './tool-presentation';

/**
 * The exact leading icon the tool's card renders. Each tool maps to the icon
 * its card passes to `FixedPartRow`; unknown tools use the generic card's Plug.
 */
export function getToolRowIcon(tool: string): LucideIcon {
  const kind = resolveToolPresentationKind(tool);
  switch (kind) {
    case 'read': {
      return Eye;
    }
    case 'edit': {
      return Pencil;
    }
    case 'write': {
      return FilePlus;
    }
    case 'bash': {
      return Terminal;
    }
    case 'glob': {
      return Search;
    }
    case 'grep': {
      return FileSearch;
    }
    case 'list': {
      return FolderOpen;
    }
    case 'patch': {
      return FileDiff;
    }
    case 'todo': {
      return ListTodo;
    }
    case 'websearch': {
      return Globe;
    }
    case 'task': {
      return Cpu;
    }
    case 'suggest': {
      return Sparkles;
    }
    case 'skill': {
      return BookOpen;
    }
    case 'generic': {
      return Plug;
    }
    default: {
      const exhaustive: never = kind;
      void exhaustive;
      return Plug;
    }
  }
}
