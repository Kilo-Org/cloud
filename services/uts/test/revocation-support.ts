import { FEED_SHARD_COUNT } from '@kilocode/uts-contracts';
import {
  serializeList,
  shardIndexOf,
  type FeedEntry,
  type SerializedList,
} from '../src/revocation/entries';

/**
 * `entries` as `shardCount` serialized lists, the test oracle for the shards production builds
 * from `shardIndexOf` and `serializeFields`. Each shard is a whole canonical list under its own
 * hash, and the union of the shards is the whole list.
 */
export function serializeShards(
  entries: Iterable<FeedEntry>,
  shardCount: number = FEED_SHARD_COUNT
): SerializedList[] {
  const buckets: FeedEntry[][] = Array.from({ length: shardCount }, () => []);
  for (const entry of entries) {
    buckets[shardIndexOf(entry, shardCount)].push(entry);
  }
  return buckets.map(bucket => serializeList(bucket));
}
