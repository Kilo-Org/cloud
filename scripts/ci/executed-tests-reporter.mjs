import { resolve } from 'node:path';

// Writes how many tests a `node --test` process reported. When a filter selects
// nothing, the runner still reports the file itself as one passing test, so its
// summary says `tests 1`; that placeholder does not count.
export default async function* executedTests(events) {
  let count = 0;
  for await (const { type, data } of events) {
    if (type !== 'test:pass' && type !== 'test:fail') continue;
    if (data.details?.type === 'suite') continue;
    if (data.nesting === 0 && resolve(data.name) === data.file) continue;
    count += 1;
  }
  yield `${count}\n`;
}
