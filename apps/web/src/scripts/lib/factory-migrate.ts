import { migrateFactoryDatabase } from '../../lib/factory/migrate';

if (process.argv.slice(2).join(' ') !== '--apply') {
  console.error('Usage: pnpm --filter web factory:migrate --apply');
  process.exit(1);
}

migrateFactoryDatabase(process.env.FACTORY_MIGRATION_DATABASE_URL)
  .then(() => console.log('Factory migrations are up to date'))
  .catch(() => {
    console.error(
      'Factory migration failed; check the dedicated direct database connection and permissions'
    );
    process.exitCode = 1;
  });
