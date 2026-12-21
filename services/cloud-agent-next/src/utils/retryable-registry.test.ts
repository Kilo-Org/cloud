import { describe, expect, it } from 'vitest';
import { markRetryable, retryableMethodNames } from './retryable-registry.js';

class Base {
  readValue(): number {
    return 1;
  }

  writeValue(): void {}

  replaceable(): void {}
}

markRetryable(Base.prototype.readValue);
markRetryable(Base.prototype.replaceable);

class Inheriting extends Base {}

class Overriding extends Base {
  override replaceable(): void {}
}

class Remarked extends Base {
  override replaceable(): void {}
}

markRetryable(Remarked.prototype.replaceable);

describe('retryableMethodNames', () => {
  it('returns a marked method that a subclass inherits', () => {
    expect(retryableMethodNames(Inheriting.prototype)).toContain('readValue');
  });

  it('returns a marked method the class marks itself', () => {
    expect(retryableMethodNames(Base.prototype)).toContain('readValue');
  });

  it('does not return an unmarked method', () => {
    expect(retryableMethodNames(Base.prototype)).not.toContain('writeValue');
  });

  it('does not return a marked base method that a subclass overrides unmarked', () => {
    expect(retryableMethodNames(Overriding.prototype)).not.toContain('replaceable');
  });

  it('returns a base method that a subclass overrides and marks again', () => {
    expect(retryableMethodNames(Remarked.prototype)).toContain('replaceable');
  });
});
