#!/usr/bin/env node
// Remove services/pages from a production deploy matrix only when the Pages opt-in and the
// production deploy-token selector are both exactly `sts`. Otherwise pages stays in the normal
// matrix, which is the legacy and non-opted-in behaviour. Prints the JSON matrix only.
const [matrixJson, environment, pagesSource, deploySource] = process.argv.slice(2);
let matrix;
try {
  matrix = JSON.parse(matrixJson);
} catch {
  console.error('matrix is not JSON');
  process.exit(1);
}
if (!Array.isArray(matrix)) {
  console.error('matrix is not an array');
  process.exit(1);
}
const separate = environment === 'production' && pagesSource === 'sts' && deploySource === 'sts';
console.log(
  JSON.stringify(separate ? matrix.filter(worker => worker !== 'services/pages') : matrix)
);
