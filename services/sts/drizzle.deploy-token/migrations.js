import journal from './meta/_journal.json';
import m0000 from './0000_acoustic_menace.sql';
import m0001 from './0001_atomic_slot_metadata.sql';

export default {
  journal,
  migrations: {
    m0000,
    m0001,
  },
};
