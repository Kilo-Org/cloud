import journal from './meta/_journal.json';
import m0000 from './0000_spicy_doomsday.sql';
import m0001 from './0001_silky_kulan_gath.sql';
import m0002 from './0002_usage_ingest_health.sql';

export default {
  journal,
  migrations: {
    m0000,
    m0001,
    m0002,
  },
};
