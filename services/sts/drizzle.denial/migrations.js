import journal from './meta/_journal.json';
import m0000 from './0000_optimal_gunslinger.sql';
import m0001 from './0001_denial_applied.sql';
import m0002 from './0002_denial_applied_applied_at_idx.sql';

export default {
  journal,
  migrations: {
    m0000,
    m0001,
    m0002,
  },
};
