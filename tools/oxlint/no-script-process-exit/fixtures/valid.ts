type ScriptOutcome = { exitCode: number };

function withShadowedGlobal(globalThis: { process: { exit: () => void } }) {
  globalThis.process.exit();
}

withShadowedGlobal({ process: { exit: () => {} } });

export async function run(): Promise<ScriptOutcome | void> {
  process.exitCode = 1;
  const localProcess = { exit: (_code: number) => {} };
  localProcess.exit(1);
  {
    const process = { exit: (_code: number) => {} };
    process.exit(1);
  }
  if (process.exitCode === 1) {
    return { exitCode: 1 };
  }
  return;
}
