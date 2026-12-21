import journal from './meta/_journal.json';
import m0000 from './0000_db_migration_lease.sql';
import m0001 from './0001_db_migration_lease_alarm_indexes.sql';

export default {
  journal,
  migrations: {
    m0000,
    m0001,
  },
};
