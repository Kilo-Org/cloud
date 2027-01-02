import journal from './meta/_journal.json';
import m0000 from './0000_youthful_alex_power.sql';
import m0001 from './0001_attribution_target_status_created_id.sql';
import m0002 from './0002_attribution_target_created_id.sql';
import m0003 from './0003_lines_added_attribution_line_number.sql';
import m0004 from './0004_attribution_target_status_branch_created_id.sql';

export default {
  journal,
  migrations: {
    m0000,
    m0001,
    m0002,
    m0003,
    m0004,
  },
};
