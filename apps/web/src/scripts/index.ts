// Load environment variables before any other imports
import '../lib/load-env';

// get all folders in the src/scripts directory excluding './lib'
import { readdirSync } from 'fs';
import { join } from 'path';
import { exitCodeForOutcome } from './lib/script-outcome';

// set this to true so other files can look & see if different config is needed
// primarily used in the database file to configure database connections
process.env.IS_SCRIPT = 'true';

const scriptsDir = join(__dirname, '../scripts');
const folders = readdirSync(scriptsDir, { withFileTypes: true })
  .filter(dir => dir.isDirectory() && dir.name !== 'lib')
  .map(dir => dir.name);

const args = process.argv.slice(2);

function isMissingDrizzleConfigError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);

  return (
    message.includes('POSTGRES_URL not configured') ||
    message.includes('POSTGRES_URL_PRODUCTION not configured') ||
    message.includes('Missing required environment variable POSTGRES_CONNECT_TIMEOUT') ||
    message.includes('Missing required environment variable POSTGRES_SCRIPT_URL')
  );
}

async function closeAllDrizzleConnectionsIfConfigured(): Promise<void> {
  try {
    const { closeAllDrizzleConnections } = await import('@kilocode/web-shared/lib/drizzle');
    await closeAllDrizzleConnections();
  } catch (error) {
    if (isMissingDrizzleConfigError(error)) {
      return;
    }

    throw error;
  }
}

// if no arguments print out all available scripts by listing all folders
// and each file in the folder
if (args.length === 0) {
  console.log('Available scripts:');
  folders.forEach(folder => {
    console.log(`${folder}`);
    const files = readdirSync(join(scriptsDir, folder)).filter(
      file => file.endsWith('.ts') || file.endsWith('.js')
    );
    files.forEach(file => {
      console.log(`  ${file.replace('.ts', '')}`);
    });
  });
  process.exit(0);
}

// first arg is script folder, second is file name
const scriptFolder = args[0];
const scriptFile = `${args[1]}.ts`;

// if the file exports an async run function, call it
if (folders.includes(scriptFolder)) {
  const scriptPath = join(scriptsDir, scriptFolder, scriptFile);
  import(scriptPath)
    .then(async module => {
      if (module.run && typeof module.run === 'function') {
        // call run with args minus the two we used in this script
        const res = module.run(...args.slice(2));
        if (!res || !(res instanceof Promise)) {
          console.error(`The run function in ${scriptFile} must return a Promise.`);
          process.exitCode = 1;
          return;
        }
        const outcome: unknown = await res;
        // Close database pool after successful script completion
        await closeAllDrizzleConnectionsIfConfigured();
        // Set the code instead of calling process.exit: stdout to a pipe is asynchronous, and an
        // immediate exit truncates the result the operator runner parses. A script can resolve
        // `{ exitCode }` (a ScriptOutcome) to report a non-failure outcome, such as an incomplete
        // run. The code must be an integer from 0 to 255; any other resolved value is reported as
        // an error and exits 1, and resolving nothing exits 0. A throw still exits 1.
        process.exitCode = exitCodeForOutcome(outcome);
      } else {
        console.error(`No run function found in ${scriptFile}`);
        process.exitCode = 1;
      }
    })
    .catch(async err => {
      console.error(`Error running script ${scriptFile}:`, err);
      // Close database pool even on error
      try {
        await closeAllDrizzleConnectionsIfConfigured();
      } catch (closeErr) {
        console.error('Error closing database connections:', closeErr);
      }
      process.exitCode = 1;
    });
} else {
  console.error(
    `Script folder ${scriptFolder} does not exist. Available folders: ${folders.join(', ')}`
  );
  process.exitCode = 1;
}
