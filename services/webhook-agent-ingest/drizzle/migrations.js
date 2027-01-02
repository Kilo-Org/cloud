import journal from './meta/_journal.json';
import m0000 from './0000_lumpy_loners.sql';
import m0001 from './0001_dear_tombstone.sql';
import m0002 from './0002_first_mephisto.sql';
import m0003 from './0003_sparkling_kate_bishop.sql';
import m0004 from './0004_bumpy_firebird.sql';
import m0005 from './0005_open_morph.sql';
import m0006 from './0006_noisy_daredevil.sql';
import m0007 from './0007_fresh_manta.sql';
import m0008 from './0008_existing_chat_target.sql';
import m0009 from './0009_callback_capability.sql';
import m0010 from './0010_automation_runtime_claim.sql';
import m0011 from './0011_skip_if_running.sql';
import m0012 from './0012_requests_created_at_index.sql';
import m0013 from './0013_requests_status_created_at_id_index.sql';
import m0014 from './0014_requests_idempotency_key.sql';
import m0015 from './0015_requests_enqueue_pending.sql';
import m0016 from './0016_requests_manual_invocation.sql';
import m0017 from './0017_trigger_registry_fence.sql';
import m0018 from './0018_trigger_config_generation.sql';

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
    m0018,
  },
};
