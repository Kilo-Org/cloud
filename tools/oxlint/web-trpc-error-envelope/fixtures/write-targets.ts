declare const error: {
  data?: { code?: string; message?: string; upstreamCode?: string; httpStatus?: number };
  shape?: { data?: { code?: string; httpStatus?: number } };
};

export function writes(error: {
  data?: { code?: string; message?: string; upstreamCode?: string; httpStatus?: number };
}) {
  (error.data.code as unknown as number)++;
  error.data.code!++;
  error.data.message = 'MUTATED';
  error.data.httpStatus = 500;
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
  (error as { shape?: { data?: { httpStatus?: number } } }).shape!.data!.httpStatus = 500;
  delete error.shape?.data?.code;
}
