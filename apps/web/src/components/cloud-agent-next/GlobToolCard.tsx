import { Search } from 'lucide-react';
import { SearchToolCard } from './SearchToolCard';
import type { ToolPart } from './types';

export function GlobToolCard({ toolPart }: { toolPart: ToolPart }) {
  const pattern =
    typeof toolPart.state.input.pattern === 'string' ? toolPart.state.input.pattern : '';
  return (
    <SearchToolCard
      toolPart={toolPart}
      icon={Search}
      title="Glob"
      subtitleArgs={[pattern && `pattern=${pattern}`]}
      runningLabel="Searching files..."
    />
  );
}
