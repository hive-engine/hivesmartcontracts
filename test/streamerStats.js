/* eslint-env mocha */
const assert = require('assert').strict;
const { formatNodeFetchAverage } = require('../libs/util/streamerStats');

describe('Streamer node fetch average formatting', () => {
  it('prints n/a instead of NaN when a node has zero requests', () => {
    assert.equal(
      formatNodeFetchAverage('https://api.deathwing.me', 0, 0),
      'Node block fetch average for https://api.deathwing.me is n/a with 0 requests',
    );
  });

  it('computes the mean fetch time when requests have been recorded', () => {
    assert.equal(
      formatNodeFetchAverage('https://api.hive.blog', 1500, 4),
      'Node block fetch average for https://api.hive.blog is 375 with 4 requests',
    );
  });
});
