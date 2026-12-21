import { describe, expect, it } from 'vitest';
import { createAwsObjectStore } from './object-store.js';

const credentials = {
  accessKeyId: 'ASIATEST000000000000',
  secretAccessKey: 'test-secret',
  sessionToken: 'test-token',
};
const launchKey =
  'kilo/launch/arn:aws:ec2:us-east-1:123456789012:instance/i-0123456789abcdef0/11111111-1111-4111-8111-111111111111.json';
const stoppedKey = launchKey.replace('/launch/', '/stopped/');

describe('EC2 object store', () => {
  it('rejects invalid artifact bucket names', () => {
    for (const bucket of ['Bad_Bucket', 'ab', '-bucket', 'bucket-', 'a'.repeat(64)]) {
      expect(() => createAwsObjectStore({ credentials, region: 'us-east-1', bucket })).toThrow(
        'Invalid AWS artifact bucket'
      );
    }
  });

  it('reads and deletes clean stop markers in the configured region', async () => {
    const requests: Request[] = [];
    let status = 200;
    const store = createAwsObjectStore({
      credentials,
      region: 'us-east-1',
      bucket: 'customer-artifacts',
      fetch: async input => {
        requests.push(input);
        return new Response(null, { status });
      },
    });

    await expect(store.cleanStopExists(stoppedKey)).resolves.toBe(true);
    expect(requests[0]?.method).toBe('HEAD');
    expect(new URL(requests[0]!.url).hostname).toBe(
      'customer-artifacts.s3.us-east-1.amazonaws.com'
    );
    expect(new URL(requests[0]!.url).pathname).toBe(`/${stoppedKey}`);

    status = 404;
    await expect(store.cleanStopExists(stoppedKey)).resolves.toBe(false);

    status = 403;
    await expect(store.cleanStopExists(stoppedKey)).rejects.toMatchObject({ status: 403 });

    status = 204;
    await expect(store.deleteCleanStop(stoppedKey)).resolves.toBeUndefined();
    expect(requests.at(-1)?.method).toBe('DELETE');
    expect(new URL(requests.at(-1)!.url).hostname).toBe(
      'customer-artifacts.s3.us-east-1.amazonaws.com'
    );
    expect(new URL(requests.at(-1)!.url).pathname).toBe(`/${stoppedKey}`);
  });

  it('reads and deletes launch documents in the configured region', async () => {
    const requests: Request[] = [];
    let status = 200;
    const store = createAwsObjectStore({
      credentials,
      region: 'us-east-1',
      bucket: 'customer-artifacts',
      fetch: async input => {
        requests.push(input);
        return new Response(null, { status });
      },
    });

    await expect(store.launchExists(launchKey)).resolves.toBe(true);
    expect(requests[0]?.method).toBe('HEAD');
    expect(new URL(requests[0]!.url).pathname).toBe(`/${launchKey}`);

    status = 404;
    await expect(store.launchExists(launchKey)).resolves.toBe(false);

    status = 204;
    await expect(store.deleteLaunch(launchKey)).resolves.toBeUndefined();
    expect(requests.at(-1)?.method).toBe('DELETE');
    expect(new URL(requests.at(-1)!.url).pathname).toBe(`/${launchKey}`);
  });

  it('rejects invalid kind, region, traversal, and arbitrary keys asynchronously', async () => {
    let fetchCalls = 0;
    const store = createAwsObjectStore({
      credentials,
      region: 'us-east-1',
      bucket: 'customer-artifacts',
      fetch: async () => {
        fetchCalls += 1;
        throw new Error('unexpected S3 request');
      },
    });
    const crossRegion = (key: string) => key.replace('us-east-1', 'us-west-2');

    for (const key of [
      launchKey,
      crossRegion(stoppedKey),
      'kilo/stopped/../other.json',
      'proxy/private/ca.key',
    ]) {
      const promise = store.cleanStopExists(key);
      expect(promise).toBeInstanceOf(Promise);
      await expect(promise).rejects.toThrow('Invalid AWS EC2 object key');
    }
    for (const key of [
      launchKey,
      crossRegion(stoppedKey),
      'kilo/stopped/../other.json',
      'proxy/private/ca.key',
    ]) {
      const promise = store.deleteCleanStop(key);
      expect(promise).toBeInstanceOf(Promise);
      await expect(promise).rejects.toThrow('Invalid AWS EC2 object key');
    }
    for (const key of [
      stoppedKey,
      crossRegion(launchKey),
      'kilo/launch/../other.json',
      'proxy/private/ca.key',
    ]) {
      const promise = store.launchExists(key);
      expect(promise).toBeInstanceOf(Promise);
      await expect(promise).rejects.toThrow('Invalid AWS EC2 object key');
    }
    for (const key of [
      stoppedKey,
      crossRegion(launchKey),
      'kilo/launch/../other.json',
      'proxy/private/ca.key',
    ]) {
      const promise = store.deleteLaunch(key);
      expect(promise).toBeInstanceOf(Promise);
      await expect(promise).rejects.toThrow('Invalid AWS EC2 object key');
    }
    expect(fetchCalls).toBe(0);
  });

  it('writes only an instance-scoped launch key and prevents replacement', async () => {
    const store = createAwsObjectStore({
      credentials,
      region: 'us-east-1',
      bucket: 'customer-artifacts',
      fetch: async input => {
        expect(input.method).toBe('PUT');
        expect(input.headers.get('if-none-match')).toBe('*');
        expect(await input.text()).toBe('launch');
        return new Response(null, { status: 200 });
      },
    });
    await store.putLaunch(launchKey, 'launch');
    for (const key of [
      'proxy/private/ca.key',
      'kilo/launch/../other.json',
      launchKey.replace('us-east-1', 'us-west-2'),
      launchKey.replace('/launch/', '/stopped/'),
    ]) {
      await expect(store.putLaunch(key, 'launch')).rejects.toThrow('Invalid AWS EC2 object key');
    }
  });
});
