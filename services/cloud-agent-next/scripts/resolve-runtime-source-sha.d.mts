export declare function resolveRuntimeSourceSha(options: {
  repo?: string;
  sourceSha: string;
}): string;

export declare function assertRuntimeSourceCandidate(options: {
  repo?: string;
  sourceSha: string;
  runtimeSourceSha: string;
}): string;
