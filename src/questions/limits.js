// Hard ceilings, not targets. A publisher's lower limits always win.
export const LIMITS = Object.freeze({
  questionChars: 500, bodyBytes: 65536, contextBytes: 4096, replayBytes: 8192,
  searchBodyBytes: 16384, detailBodyBytes: 4096, cursorChars: 2048,
  candidates: 200, attempts: 2, livePortals: 3, liveSourceMs: 6000, liveMs: 8000,
  fetchMs: 15000, upstreamMs: 25000, redirects: 5, bytes: 12 * 1024 * 1024,
  rows: 50000, columns: 60, distributions: 20, recordsPerSource: 3000,
  recordsPerShard: 500, shardBytes: 1048576, shardReads: 8, cacheSeconds: 3600,
  searchLimit: 50, pageSize: 100, queryTokens: 32, queryConcepts: 16,
  graphSeeds: 10, graphNeighbors: 25, graphNodes: 100, overlaySeconds: 900,
  overlayBytes: 262144, overlayNodes: 100, overlayEdges: 500, uiPageSize: 50,
});
