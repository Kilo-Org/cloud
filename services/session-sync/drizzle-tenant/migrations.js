import journal from './meta/_journal.json';
import m0000 from './0000_furry_senator_kelly.sql';
import m0001 from './0001_superb_pandemic.sql';
import m0002 from './0002_creator_session_order.sql';
import m0003 from './0003_high_frank_castle.sql';
import m0004 from './0004_created_sessions_live_indexes.sql';

export default {
  journal,
  migrations: {
    m0000,
    m0001,
    m0002,
    m0003,
    m0004,
  },
};
