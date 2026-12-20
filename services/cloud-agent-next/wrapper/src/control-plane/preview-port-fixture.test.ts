import { describe, expect, spyOn, test } from 'bun:test';
import { closedLoopbackPort } from './preview-port-fixture.js';

describe('closedLoopbackPort', () => {
  test('stops the IPv4 listener when the IPv6 probe fails unexpectedly', () => {
    const stop = spyOn({ stop() {} }, 'stop');
    const listen = spyOn(Bun, 'listen').mockImplementation(((options: {
      hostname: string;
      port: number;
    }) => {
      if (options.hostname === '127.0.0.1') {
        return { stop, port: options.port } as unknown as ReturnType<typeof Bun.listen>;
      }
      const error = new Error('permission denied') as Error & { code: string };
      error.code = 'EACCES';
      throw error;
    }) as unknown as typeof Bun.listen);
    try {
      expect(() => closedLoopbackPort()).toThrow('permission denied');
      expect(stop).toHaveBeenCalledTimes(1);
      expect(stop).toHaveBeenCalledWith(true);
    } finally {
      listen.mockRestore();
    }
  });
});
