import { expect, it } from 'vitest';

// Temporary test for checking branch protection: this pull request must not be mergeable.
it('fails on purpose', () => {
  expect(1).toBe(2);
});
