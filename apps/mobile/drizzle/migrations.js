// This file is required for Expo/React Native SQLite migrations - https://orm.drizzle.team/quick-sqlite/expo

import journal from './meta/_journal.json';
import m0000 from './0000_material_toad.sql';
import m0001 from './0001_safe_hellfire_club.sql';
import m0002 from './0002_majestic_old_lace.sql';
import m0003 from './0003_quick_chat_titles.sql';
import m0004 from './0004_mushy_bloodstrike.sql';
import m0005 from './0005_sad_famine.sql';
import m0006 from './0006_ssh_account_scope.sql';
import m0007 from './0007_kv_scope_updated_at.sql';
import m0008 from './0008_kv_blank_candidate_draft_scope.sql';
import m0009 from './0009_ssh_known_hosts_case_insensitive.sql';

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
