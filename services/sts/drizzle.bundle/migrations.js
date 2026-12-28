import journal from './meta/_journal.json';
import m0000 from './0000_stiff_crusher_hogan.sql';
import m0001 from './0001_slimy_sandman.sql';
import m0002 from './0002_bundle_delivered_key.sql';
import m0003 from './0003_audit_event_created_at.sql';

export default {
  journal,
  migrations: {
    m0000,
    m0001,
    m0002,
    m0003,
  },
};
