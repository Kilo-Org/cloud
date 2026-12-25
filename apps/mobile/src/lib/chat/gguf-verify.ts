import {
  type GgufDownloadProblem,
  type GgufInspect,
  type GgufModelRecord,
  type GgufStorage,
  settled,
} from './gguf-records';
import { type GgufTransfer, moveIntoPlace, PASSES, verifyChecksums } from './gguf-transfers';

/**
 * Every failure a check can report, derived from the download's own problems so
 * the caller can report it unchecked. The store decides when space or the
 * network failed; a check only ever judges the files.
 */
type GgufVerificationProblem = Extract<
  GgufDownloadProblem,
  'checksum' | 'unreadable' | 'invalidFile' | 'writeFailed'
>;

export type GgufVerification =
  | { readonly ok: true; readonly model: GgufModelRecord }
  | { readonly ok: false; readonly problem: GgufVerificationProblem };

/**
 * Verifies the finished files' checksums once, reads them for the model they
 * describe, moves them to their model names, and reports the model. A load the
 * device refused is no verdict on the bytes - it may be short of memory - so
 * only the load runs once more, without hashing the already verified files
 * again. A checksum mismatch is the verdict itself and is never read again, and
 * a model whose projector does not read images is not the model the catalog
 * promised: that verdict cannot change between reads, so it ends the check.
 * The move that follows has three outcomes: a file in place ends the check with
 * the model's record, a move the device refused is `writeFailed`, and a file
 * that is neither partial nor in place is `invalidFile`.
 *
 * A hash the device would not compute after its retry is `unreadable`, which
 * says nothing about the bytes, and a load it refused on the last pass is
 * `invalidFile`.
 */
export async function verifyModel(
  storage: GgufStorage,
  inspect: GgufInspect,
  input: {
    readonly fileId: string;
    readonly name: string;
    readonly transfers: readonly GgufTransfer[];
    /** Every file of the model, as they arrived. */
    readonly sizeBytes: number;
  }
): Promise<GgufVerification> {
  const { transfers } = input;
  const [model, projector] = transfers;
  if (model === undefined) {
    return { ok: false, problem: 'invalidFile' };
  }
  const checksum = await verifyChecksums(storage, transfers);
  if (checksum !== 'verified') {
    return { ok: false, problem: checksum };
  }
  const modelPath = storage.path(model.part);
  const projectorPath = projector === undefined ? undefined : storage.path(projector.part);
  for (let pass = 0; pass < PASSES; pass += 1) {
    // eslint-disable-next-line no-await-in-loop -- one load at a time bounds memory and CPU
    const read = await settled(inspect(modelPath, projectorPath));
    if (read.ok) {
      // A projector that reads no images cannot change between reads, so it ends
      // verification here instead of loading the model again.
      if (projector !== undefined && !read.value.vision) {
        return { ok: false, problem: 'invalidFile' };
      }
      const move = moveIntoPlace(storage, transfers);
      if (move === 'refused') {
        return { ok: false, problem: 'writeFailed' };
      }
      if (move === 'missing') {
        return { ok: false, problem: 'invalidFile' };
      }
      return {
        ok: true,
        model: {
          fileId: input.fileId,
          name: input.name,
          url: model.url,
          sizeBytes: input.sizeBytes,
          contextWindow: read.value.contextWindow,
          tools: read.value.tools,
          vision: projector !== undefined,
          thinking: read.value.thinking,
        },
      };
    }
  }
  return { ok: false, problem: 'invalidFile' };
}
