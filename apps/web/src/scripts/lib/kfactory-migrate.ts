import { migrateKFactoryDatabase } from '../../lib/kfactory/migrate';

if (process.argv.slice(2).join(' ') !== '--apply') {
  console.error('Usage: pnpm --filter web kfactory:migrate --apply');
  process.exit(1);
}

migrateKFactoryDatabase(process.env.FACTORY_MIGRATION_DATABASE_URL)
  .then(() => console.log('KFactory migrations are up to date'))
  .catch(() => {
    console.error(
      'KFactory migration failed; check the dedicated direct database connection and permissions'
    );
    process.exitCode = 1;
  });
