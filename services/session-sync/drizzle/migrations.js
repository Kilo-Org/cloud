import journal from './meta/_journal.json';
import m0000 from './0000_rapid_thanos.sql';
import m0001 from './0001_lean_redwing.sql';
import m0002 from './0002_nosy_alice.sql';
import m0003 from './0003_slimy_doctor_spectrum.sql';
import m0004 from './0004_session_roles.sql';
import m0005 from './0005_session_status.sql';
import m0006 from './0006_strong_excalibur.sql';
import m0007 from './0007_lonely_nemesis.sql';
import m0008 from './0008_generated_title.sql';
import m0009 from './0009_blobs_pending_epoch_idx.sql';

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
  },
};
