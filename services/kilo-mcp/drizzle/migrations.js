import journal from './meta/_journal.json';
import m0000 from './0000_happy_zaladane.sql';
import m0001 from './0001_cynical_karen_page.sql';
import m0002 from './0002_square_the_spike.sql';
import m0003 from './0003_wandering_colleen_wing.sql';
import m0004 from './0004_refresh_token_history.sql';
import m0005 from './0005_approval_queue.sql';
import m0006 from './0006_lovely_hammerhead.sql';
import m0007 from './0007_drop_approval_queue.sql';
import m0008 from './0008_watery_jazinda.sql';
import m0009 from './0009_pending_flow_token.sql';
import m0010 from './0010_pairing_user_code.sql';
import m0011 from './0011_pending_expires_index.sql';
import m0012 from './0012_living_blade.sql';
import m0013 from './0013_backfill_previous_refresh_token.sql';
import m0014 from './0014_oauth_store_expiry_indexes.sql';
import m0015 from './0015_drop_pending_authorizations.sql';
import m0016 from './0016_refresh_token_role.sql';
import m0017 from './0017_refresh_token_history_legacy.sql';

export default {
  journal,
  migrations: {
    m0000,
    m0001,
    m0002,
    m0003,
    m0004,
    m0005,
    m0006,
    m0007,
    m0008,
    m0009,
    m0010,
    m0011,
    m0012,
    m0013,
    m0014,
    m0015,
    m0016,
    m0017,
  },
};
