/* eslint-env mocha */
const assert = require('assert').strict;
const {
  MAX_PROPOSE_ROUND_RETRIES,
  getRetryDelay,
  isRetryableTimeoutError,
  isRetryableRoundError,
  getRoundHashMismatchError,
} = require('../libs/util/p2pRetry');

describe('P2P round retry backoff', () => {
  it('uses capped exponential delays with additive jitter', () => {
    assert.equal(getRetryDelay(0, () => 0), 8000);
    assert.equal(getRetryDelay(1, () => 0), 16000);
    assert.equal(getRetryDelay(2, () => 0), 32000);
    assert.equal(getRetryDelay(2, () => 0.999), 32999);
    assert.equal(getRetryDelay(5, () => 0), 60000);
  });

  it('keeps the worst-case retry window inside a two-minute round', () => {
    let maximumBackoffMs = 0;
    for (let retry = 0; retry < MAX_PROPOSE_ROUND_RETRIES; retry += 1) {
      maximumBackoffMs += getRetryDelay(retry, () => 0.999);
    }

    const maximumRequestTimeMs = (MAX_PROPOSE_ROUND_RETRIES + 1) * 10000;
    assert.equal(maximumBackoffMs, 58997);
    assert.ok(maximumBackoffMs + maximumRequestTimeMs < 120000);
  });

  it('detects both OS-level ETIMEDOUT and Axios request timeouts', () => {
    assert.equal(isRetryableTimeoutError(new Error('connect ETIMEDOUT 1.2.3.4:5001')), true);
    assert.equal(isRetryableTimeoutError({ code: 'ETIMEDOUT', message: 'socket hang up' }), true);
    assert.equal(
      isRetryableTimeoutError({
        code: 'ECONNABORTED',
        message: 'timeout of 10000ms exceeded',
        toString() {
          return 'AxiosError: timeout of 10000ms exceeded';
        },
      }),
      true,
    );
    assert.equal(
      isRetryableTimeoutError(new Error('AxiosError: timeout of 10000ms exceeded')),
      true,
    );
    assert.equal(isRetryableTimeoutError(new Error('connect ECONNREFUSED 1.2.3.4:5001')), false);
    assert.equal(isRetryableTimeoutError(null), false);
  });
});

describe('P2P round hash verification replies', () => {
  const proposed = 'a'.repeat(64);

  it('returns no error when the calculated hash matches', () => {
    assert.equal(getRoundHashMismatchError(proposed, proposed), null);
  });

  it('replies with a retryable error when blocks are missing locally (null hash)', () => {
    const error = getRoundHashMismatchError(null, proposed);
    assert.deepEqual(error, {
      code: 404,
      message: 'current round is lower',
      data: { reason: 'blocks-missing' },
    });
    assert.equal(isRetryableRoundError(error), true);
  });

  it('replies with a hard, non-retryable error when the hash differs', () => {
    const error = getRoundHashMismatchError('b'.repeat(64), proposed);
    assert.deepEqual(error, { code: 404, message: 'round hash different' });
    assert.equal(isRetryableRoundError(error), false);
  });

  it('does not treat an empty-range hash as retryable', () => {
    const error = getRoundHashMismatchError('', proposed);
    assert.equal(error.message, 'round hash different');
    assert.equal(isRetryableRoundError(error), false);
  });

  it('keeps retrying on the existing proposer error messages', () => {
    assert.equal(isRetryableRoundError({ code: 404, message: 'current round is lower' }), true);
    assert.equal(isRetryableRoundError({ code: 404, message: 'current witness is different' }), true);
    assert.equal(isRetryableRoundError({ code: 401, message: 'invalid signature' }), false);
    assert.equal(isRetryableRoundError(null), false);
  });
});
