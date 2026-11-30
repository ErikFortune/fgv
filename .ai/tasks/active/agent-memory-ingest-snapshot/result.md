# agent-memory-ingest-snapshot — result

## Prediction (written before the after-run)

Stated against `perf/ingestScaling.js` (arm A shape: N seeded claims at 50 per document, probe of
10 fragments x 5 claims, one `ingestItem` per claim, means over the 50 claim items):

1. **Entries listed per item and file reads per item are constant within ±20 % from N=100 to
   N=1000**, on both the in-memory tree and the filesystem tree.
2. **Mean ms per claim item grows by less than 2x from N=100 to N=1000**, on both trees.

What a miss means: (1) missing says some per-item path still lists or reads in proportion to the vault
and the design is incomplete; (2) missing with (1) holding says a CPU term (an O(N) envelope scan) is
large enough to matter, which is a finding to record and attribute, not a threshold to move.

## BEFORE — `main` code (`4a716dcbc`, harness only)

`node perf/ingestScaling.js 0,100,1000 memory,fs`, node v22.23.4, 4 cpus:

| tree | N claims | records after | ms/claim item | getChildren/item | entries listed/item | child lookups/item | file reads/item | KB read/item |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| memory | 0 | 61 | 7.70 | 117.0 | 1063.6 | 0.0 | 31.7 | 12.7 |
| memory | 100 | 183 | 39.25 | 569.0 | 17796.1 | 0.0 | 157.7 | 61.1 |
| memory | 1000 | 1281 | 1299.96 | 4637.0 | 1119570.7 | 0.0 | 1291.7 | 503.0 |
| fs | 0 | 61 | 10.10 | 117.0 | 1063.6 | 0.0 | 31.7 | 12.7 |
| fs | 100 | 183 | 73.22 | 569.0 | 17796.1 | 0.0 | 157.7 | 61.1 |
| fs | 1000 | 1281 | 3225.09 | 4637.0 | 1119570.7 | 0.0 | 1291.7 | 503.0 |
