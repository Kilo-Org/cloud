import journal from './meta/_journal.json';
import m0000 from './0000_redundant_slyde.sql';
import m0001 from './0001_common_blackheart.sql';
import m0002 from './0002_watery_venus.sql';
import m0003 from './0003_free_valkyrie.sql';
import m0004 from './0004_giant_deathbird.sql';
import m0005 from './0005_dark_inhumans.sql';
import m0006 from './0006_vengeful_juggernaut.sql';
import m0007 from './0007_lucky_poppy.sql';
import m0008 from './0008_ingest_items_type_item_idx.sql';
import m0009 from './0009_ingest_items_inline_message_id_idx.sql';
import m0010 from './0010_ingest_items_message_paging_idx.sql';
import m0011 from './0011_session_access_cache_tables.sql';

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
  },
};
