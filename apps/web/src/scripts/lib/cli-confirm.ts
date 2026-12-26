import { createInterface } from 'readline';

export async function cliConfirm(message: string): Promise<boolean> {
  const rl = createInterface({
    input: process.stdin,
    output: process.stdout,
  });

  return new Promise(resolve => {
    rl.question(`${message} (y/N): `, answer => {
      rl.close();

      const response = answer.trim().toLowerCase();

      if (response === 'y' || response === 'yes') {
        resolve(true);
      } else {
        console.log("Exiting because you didn't confirm");
        resolve(false);
      }
    });
  });
}
