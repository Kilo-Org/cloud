// Journal and DDL stay inline so the SandboxContainers Durable Object owns its
// SQLite schema without shipping SQL migration files or JSON module imports.
const journal = {
  version: '7',
  dialect: 'sqlite',
  entries: [
    {
      idx: 0,
      version: '6',
      when: 1797900000000,
      tag: '0000_egress_audit',
      breakpoints: true,
    },
  ],
};
const m0000 = `CREATE TABLE IF NOT EXISTS \`egress_audit\` (
	\`id\` integer PRIMARY KEY NOT NULL,
	\`request_id\` text NOT NULL,
	\`allocation_ref\` text NOT NULL,
	\`timestamp\` text NOT NULL,
	\`scope\` text,
	\`method\` text NOT NULL,
	\`hostname\` text NOT NULL,
	\`protocol\` text NOT NULL,
	\`port\` integer NOT NULL,
	\`decision\` text NOT NULL,
	\`credential_key\` text,
	\`credential_decision\` text,
	\`credential_decisions\` text,
	\`committed_at_ms\` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS \`egress_audit_request_id_unique\` ON \`egress_audit\` (\`request_id\`);--> statement-breakpoint
CREATE TABLE IF NOT EXISTS \`egress_audit_meta\` (
	\`key\` text PRIMARY KEY NOT NULL,
	\`value\` text NOT NULL
);`;

export default {
  journal,
  migrations: {
    m0000,
  },
};
