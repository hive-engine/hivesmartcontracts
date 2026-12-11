const formatNodeFetchAverage = (node, totalTimeMs, requestCount) => {
  const count = Number.isFinite(requestCount) && requestCount > 0 ? requestCount : 0;
  const average = count > 0 ? totalTimeMs / count : 'n/a';
  return `Node block fetch average for ${node} is ${average} with ${count} requests`;
};

module.exports = {
  formatNodeFetchAverage,
};
