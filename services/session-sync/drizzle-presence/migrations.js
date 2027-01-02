import journal from './meta/_journal.json';
import m0000 from './0000_presence_transport.sql';
import m0001 from './0001_presence_command_receipts.sql';

export default {
  journal,
  migrations: {
    m0000,
    m0001,
  },
};
