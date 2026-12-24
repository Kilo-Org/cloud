/** A Node double of the Workers `FixedLengthStream`, with the runtime's limits and messages. */
export class FixedLengthStreamStub extends TransformStream<Uint8Array, Uint8Array> {
  constructor(expectedLength: number) {
    let written = 0;
    super({
      transform(chunk, controller) {
        written += chunk.byteLength;
        if (written > expectedLength) {
          throw new TypeError('Attempt to write too many bytes through a FixedLengthStream.');
        }
        controller.enqueue(chunk);
      },
      flush() {
        if (written < expectedLength) {
          throw new TypeError('FixedLengthStream did not see all expected bytes before close().');
        }
      },
    });
  }
}
