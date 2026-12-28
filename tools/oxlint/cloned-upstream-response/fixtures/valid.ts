import { readBoundedErrorBody } from '@kilocode/web-shared/lib/ai-gateway/bounded-error-body';

async function bounded(response: Response): Promise<unknown> {
  const body = await readBoundedErrorBody(response.clone());
  return body;
}

async function uncloned(response: Response): Promise<unknown> {
  await response.json();
  await response.text();
  const reader = response.body?.getReader();
  return reader;
}

async function nonBodyMembers(response: Response): Promise<unknown> {
  const headers = response.clone().headers;
  const body = response.clone().body;
  const reader = body?.getReader();
  return response.clone().ok ? headers : reader;
}

export { bounded, nonBodyMembers, uncloned };
