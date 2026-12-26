'use client';

export function Dashboard({ items }: { items: string[] }) {
  const width = window.innerWidth; // reported
  const agent = useMemo(() => navigator.userAgent, []); // reported
  const [stored] = useState(() => localStorage.getItem('token')); // reported
  const path = typeof window !== 'undefined' ? window.location?.pathname : ''; // reported
  const label = items.map(item => item || document.title).join(', '); // reported
  return (
    <section>
      <p>{typeof window !== 'undefined' ? window.location?.pathname : '' /* reported */}</p>
      <p>{document.title /* reported */}</p>
      <p>{sessionStorage.getItem('tab') /* reported */}</p>
      <span>{width + agent.length + stored.length + path.length + label.length}</span>
    </section>
  );
}

export const InlineMetrics = () => <span>{navigator.language}</span>; // reported
