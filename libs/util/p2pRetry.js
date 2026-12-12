const MAX_PROPOSE_ROUND_RETRIES = 3;
const BASE_RETRY_DELAY_MS = 8000;
const MAX_RETRY_DELAY_MS = 60000;
const RETRY_JITTER_MS = 1000;

// Jitter only schedules network retries; it never affects block or signature calculations.
const getRetryDelay = (retry, random = Math.random) => {
  const exponentialDelay = Math.min(BASE_RETRY_DELAY_MS * (2 ** retry), MAX_RETRY_DELAY_MS);
  return exponentialDelay + Math.floor(random() * RETRY_JITTER_MS);
};

const isRetryableTimeoutError = (error) => {
  if (!error) return false;
  if (error.code === 'ETIMEDOUT' || error.code === 'ECONNABORTED') {
    return true;
  }
  const message = String(error);
  return message.includes('ETIMEDOUT')
    || message.includes('ECONNABORTED')
    || /timeout of \d+ms exceeded/i.test(message);
};

// Existing proposers already retry on these two messages, so replies must use them verbatim.
// 'current round is lower' is reused (not a new string) so peers that are merely behind are
// retried without a coordinated upgrade. Here it means "this peer's chain is behind the
// proposal", not that its round counter is lower.
const ROUND_LOWER_ERROR_MESSAGE = 'current round is lower';
const WITNESS_DIFFERENT_ERROR_MESSAGE = 'current witness is different';
const ROUND_HASH_DIFFERENT_ERROR_MESSAGE = 'round hash different';
const BLOCKS_MISSING_REASON = 'blocks-missing';

const isRetryableRoundError = (error) => !!error
  && (error.message === ROUND_LOWER_ERROR_MESSAGE
    || error.message === WITNESS_DIFFERENT_ERROR_MESSAGE);

// Returns null when the proposed hash matches, otherwise the JSON-RPC error to reply with.
// A null calculated hash means blocks are missing locally (behind, retryable); it must be
// compared strictly because an empty range yields '' and is not a retryable condition.
const getRoundHashMismatchError = (calculatedRoundHash, proposedRoundHash) => {
  if (calculatedRoundHash === proposedRoundHash) return null;
  if (calculatedRoundHash === null) {
    return {
      code: 404,
      message: ROUND_LOWER_ERROR_MESSAGE,
      data: { reason: BLOCKS_MISSING_REASON },
    };
  }
  return { code: 404, message: ROUND_HASH_DIFFERENT_ERROR_MESSAGE };
};

module.exports = {
  MAX_PROPOSE_ROUND_RETRIES,
  BLOCKS_MISSING_REASON,
  getRetryDelay,
  isRetryableTimeoutError,
  isRetryableRoundError,
  getRoundHashMismatchError,
};
