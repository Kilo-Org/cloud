import { startLaunchFromProxy } from './launch-document.mjs';

startLaunchFromProxy().catch(() => {
  console.error('Kilo sandbox launch failed');
  process.exit(1);
});
