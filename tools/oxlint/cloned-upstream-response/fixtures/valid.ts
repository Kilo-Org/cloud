import { readBoundedErrorBody } from '@kilocode/web-shared/lib/ai-gateway/bounded-error-body';
import { readTextWithinBudget } from '@/lib/bounded-service-fetch';

async function bounded(response: Response): Promise<unknown> {
  const body = await readBoundedErrorBody(response.clone());
  return body;
}

async function boundedText(response: Response): Promise<string> {
  return readTextWithinBudget(response.clone(), 1_000, 16 * 1024);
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

export { bounded, boundedText, nonBodyMembers, uncloned };
