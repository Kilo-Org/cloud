import journal from './meta/_journal.json';
import m0000 from './0000_github_app_token.sql';
import m0001 from './0001_previous_zeigeist.sql';
import m0002 from './0002_atomic_revocation_metadata.sql';
import m0003 from './0003_github_app_token_created_at.sql';

export default {
  journal,
  migrations: {
    m0000,
    m0001,
    m0002,
    m0003,
  },
};
