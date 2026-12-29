import { Info } from 'lucide-react';

export const permissionPolicySupport = {
  heading: 'Supported clients',
  clients: [
    { id: 'vscode', name: 'Kilo Code for VS Code', minimumVersion: '7.11.3+' },
    { id: 'cli-tui', name: 'Kilo CLI/TUI', minimumVersion: '7.11.3+' },
    {
      id: 'jetbrains',
      name: 'Kilo for JetBrains',
      minimumVersion: '7.2.1-rc.27+',
      bundledCoreVersion: '7.11.3',
    },
  ],
  cloudAgents: 'Cloud Agents are not supported yet.',
} as const;

export function PermissionPolicySupportNotice() {
  return (
    <section
      aria-label={permissionPolicySupport.heading}
      className="grid gap-1 rounded-lg border bg-surface-raised p-3"
    >
      <h3 className="type-label flex items-center gap-2 font-medium">
        <Info className="size-4 shrink-0 text-muted-foreground" aria-hidden />
        {permissionPolicySupport.heading}
      </h3>
      <ul className="type-label text-muted-foreground flex flex-wrap gap-x-3 gap-y-0.5">
        {permissionPolicySupport.clients.map(client => (
          <li key={client.id} className="min-w-0 break-words">
            <span className="text-foreground font-medium">{client.name}</span>{' '}
            {client.minimumVersion}
            {'bundledCoreVersion' in client ? ` (bundled Core ${client.bundledCoreVersion})` : null}
          </li>
        ))}
      </ul>
      <p className="type-label text-muted-foreground">{permissionPolicySupport.cloudAgents}</p>
    </section>
  );
}
