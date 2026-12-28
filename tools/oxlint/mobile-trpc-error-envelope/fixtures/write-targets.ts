declare const error: {
  data?: { code?: string; message?: string };
};

export function writes(error: { data?: { code?: string; message?: string } }) {
  (error.data.code as unknown as number)++;
  error.data.code!++;
  error.data.message = 'MUTATED';
  delete error?.data?.message;
  ({ message: error.data.message } = { message: 'MUTATED' });
  ({ message: error.data.message = 'MUTATED' } = { message: 'MUTATED' });
  [error.data.message] = ['MUTATED'];
  [...error.data.message] = ['MUTATED'];
  for (error.data.message of ['MUTATED']) {
    // write target
  }
  for ({ message: error.data.message } of [{ message: 'MUTATED' }]) {
    // write target
  }
}
