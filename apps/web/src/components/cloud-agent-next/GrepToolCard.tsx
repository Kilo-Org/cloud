import { FileSearch } from 'lucide-react';
import { SearchToolCard } from './SearchToolCard';
import type { ToolPart } from './types';

export function GrepToolCard({ toolPart }: { toolPart: ToolPart }) {
  const input = toolPart.state.input;
  const arg = (name: 'pattern' | 'include') => {
    const value = input[name];
    return typeof value === 'string' && value ? `${name}=${value}` : '';
  };
  return (
    <SearchToolCard
      toolPart={toolPart}
      icon={FileSearch}
      title="Grep"
      subtitleArgs={[arg('pattern'), arg('include')]}
      runningLabel="Searching content..."
    />
  );
}
