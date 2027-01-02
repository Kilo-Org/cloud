// Inlined journal and migrations so this Durable Object SQLite schema does not
// add standalone SQL migration files outside the shared PostgreSQL pipeline.
const journal = {
  version: '7',
  dialect: 'sqlite',
  entries: [
    {
      idx: 0,
      version: '6',
      when: 1797590460000,
      tag: '0000_connection_ticket_expiry',
      breakpoints: true,
    },
  ],
};

const m0000 = [
  'CREATE TABLE `connection_ticket_expiry` (`key` text PRIMARY KEY NOT NULL, `expires_at` integer NOT NULL);',
  'CREATE INDEX `connection_ticket_expiry_expires_at_idx` ON `connection_ticket_expiry` (`expires_at`);',
  'CREATE TABLE `connection_ticket_expiry_meta` (`id` integer PRIMARY KEY NOT NULL, `backfilled` integer DEFAULT 0 NOT NULL);',
].join('\n--> statement-breakpoint\n');

export default {
  journal,
  migrations: {
    m0000,
  },
};
