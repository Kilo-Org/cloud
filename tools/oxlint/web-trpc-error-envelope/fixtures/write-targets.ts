declare const error: {
  data?: { code?: string; message?: string; httpStatus?: number };
};

export function writes(error: { data?: { code?: string; message?: string; httpStatus?: number } }) {
  (error.data.code as unknown as number)++;
  error.data.code!++;
  error.data.httpStatus!++;
  error.data.message = 'MUTATED';
  error.data.httpStatus = 500;
  delete error?.data?.message;
  delete error?.data?.httpStatus;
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
