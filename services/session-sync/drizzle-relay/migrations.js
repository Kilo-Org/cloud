import journal from './meta/_journal.json';
import m0000 from './0000_native_relay.sql';
import m0001 from './0001_relay_command_indexes.sql';
import m0002 from './0002_relay_command_partial_indexes.sql';

export default {
  journal,
  migrations: {
    m0000,
    m0001,
    m0002,
  },
};
