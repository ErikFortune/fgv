# Measurements: raw tables (ingest-scaling)

Produced by `rushx bench:ingest` (harness commit `d2d5edc2`) against `@fgv/*` 5.1.0. The tables below
were rendered from the recorded runs' `results.json` by the harness's own `renderTables`
(`src/bench/ingestScaling/report.ts`), the same renderer that writes `summary.md`, so a re-run prints
directly comparable rows. Reading and attribution are in `result.md`; this file is the data.

**Probe.**
- One document of 10 fragments × 5 claims, with a new subject entity per fragment (`new-subjects`) or
  subjects drawn from the seeded pool (`existing-subjects`).
- That is 50 claim `ingestItem`s plus one for the document.
- **The on-disk rows at 5 000 claims use a 1 × 5 probe**: 5 claim items plus the document item.

**Columns.**

| Column | Meaning |
|---|---|
| `Nc / Vc / Ne / Nd / Nf` | The seeded vault: distinct claims, claim versions, entities (including one per stored document), documents, fragments. |
| `claim items` | How many claim `ingestItem`s the probe made. |
| `doc item s` | The document's own `ingestItem`. |
| `ms/claim item`, `entries/claim item`, `reads/claim item`, `KB read/claim item` | **Means over the claim `ingestItem`s only.** The document item is excluded; it is in `doc item s`. |
| Percentages | Share of probe wall time. |
| `#1 read` | The orchestrator's `store.list(scanEveryRecord())`, including the listings its reads trigger (#2). |
| `#1 cpu` | `_scopeRecords` + `_planCandidate` + `_relate` (the cycle guard). |
| `#3` | The store's admission cohort. |
| `#4` | The entity resolver. |
| `#6` | The existing-claim lookup. |
| `#7` | The re-ingest retraction. |

**Patches** (measurement only, applied at the harness level).
- `listing-cache` serves repeat `getChildren` calls from a cache that is dropped on every mutation.
- `snapshot-memo` makes the whole-vault scan re-read only the records whose index entry changed.
- `both` applies both.

**Conditions.**
- 4-core container, Node 22.
- Runs overlapped 2–3 processes, so the times carry some contention.
- Counts are exact, and identical between trees at equal probe shape.
- Seeds were accelerated by both patches, which preserve the result (see `result.md § Fidelity`).
- Probes were unpatched, except in the patched rows.

**A | new-subjects | none | memory**

| point | Nc / Vc / Ne / Nd / Nf | vault MB | claim items | total s | doc item s | ms/claim item | entries/claim item | reads/claim item | KB read/claim item | #1 read | #1 cpu | #3 cohort | #4 resolve | #6 exist | #7 retract |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| claims=0 | 0 / 0 / 0 / 0 / 0 | 0.00 | 50 | 0.34 | 0.01 | 6.2 | 1104 | 33 | 35 | 55% | 21% | 1% | 4% | 0% | 0% |
| claims=100 | 100 / 100 / 52 / 2 / 2 | 0.14 | 50 | 1.71 | 0.02 | 32.3 | 21293 | 197 | 175 | 77% | 12% | 4% | 4% | 0% | 0% |
| claims=1000 | 1000 / 1000 / 70 / 20 / 20 | 1.16 | 50 | 47.77 | 0.96 | 933.3 | 1067028 | 1137 | 1197 | 95% | 4% | 0% | 0% | 0% | 0% |
| claims=5000 | 5000 / 5000 / 150 / 100 / 100 | 5.72 | 50 | 973.73 | 19.60 | 19074.9 | 25331988 | 5313 | 5766 | 99% | 1% | 0% | 0% | 0% | 0% |

**A | new-subjects | none | fs**

| point | Nc / Vc / Ne / Nd / Nf | vault MB | claim items | total s | doc item s | ms/claim item | entries/claim item | reads/claim item | KB read/claim item | #1 read | #1 cpu | #3 cohort | #4 resolve | #6 exist | #7 retract |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| claims=0 | 0 / 0 / 0 / 0 / 0 | 0.00 | 50 | 0.57 | 0.01 | 10.8 | 1104 | 33 | 35 | 61% | 10% | 1% | 3% | 0% | 0% |
| claims=100 | 100 / 100 / 52 / 2 / 2 | 0.14 | 50 | 4.98 | 0.07 | 94.4 | 21293 | 197 | 175 | 84% | 4% | 3% | 4% | 0% | 0% |
| claims=1000 | 1000 / 1000 / 70 / 20 / 20 | 1.16 | 50 | 200.20 | 3.69 | 3924.6 | 1067028 | 1137 | 1197 | 98% | 1% | 0% | 0% | 0% | 0% |
| claims=5000 | 5000 / 5000 / 150 / 100 / 100 | 5.72 | 5 | 607.67 | 101.27 | 101260.4 | 25104283 | 5285 | 5735 | 100% | 0% | 0% | 0% | 0% | 0% |

**A | new-subjects | listing-cache | memory**

| point | Nc / Vc / Ne / Nd / Nf | vault MB | claim items | total s | doc item s | ms/claim item | entries/claim item | reads/claim item | KB read/claim item | #1 read | #1 cpu | #3 cohort | #4 resolve | #6 exist | #7 retract |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| claims=0 | 0 / 0 / 0 / 0 / 0 | 0.00 | 50 | 0.24 | 0.00 | 4.4 | 78 | 33 | 35 | 54% | 22% | 1% | 4% | 1% | 0% |
| claims=100 | 100 / 100 / 52 / 2 / 2 | 0.14 | 50 | 0.83 | 0.01 | 15.6 | 391 | 197 | 175 | 63% | 26% | 3% | 4% | 0% | 0% |
| claims=1000 | 1000 / 1000 / 70 / 20 / 20 | 1.16 | 50 | 11.07 | 0.21 | 216.1 | 3113 | 1137 | 1197 | 81% | 17% | 0% | 0% | 0% | 0% |
| claims=5000 | 5000 / 5000 / 150 / 100 / 100 | 5.72 | 50 | 154.52 | 3.00 | 3027.5 | 15209 | 5313 | 5766 | 93% | 7% | 0% | 0% | 0% | 0% |

**A | new-subjects | listing-cache | fs**

| point | Nc / Vc / Ne / Nd / Nf | vault MB | claim items | total s | doc item s | ms/claim item | entries/claim item | reads/claim item | KB read/claim item | #1 read | #1 cpu | #3 cohort | #4 resolve | #6 exist | #7 retract |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| claims=0 | 0 / 0 / 0 / 0 / 0 | 0.00 | 50 | 0.32 | 0.00 | 5.9 | 78 | 33 | 35 | 42% | 16% | 1% | 4% | 0% | 0% |
| claims=100 | 100 / 100 / 52 / 2 / 2 | 0.14 | 50 | 1.08 | 0.02 | 20.2 | 391 | 197 | 175 | 59% | 20% | 2% | 4% | 0% | 0% |
| claims=1000 | 1000 / 1000 / 70 / 20 / 20 | 1.16 | 50 | 10.43 | 0.23 | 202.4 | 3113 | 1137 | 1197 | 77% | 18% | 0% | 1% | 0% | 0% |
| claims=5000 | 5000 / 5000 / 150 / 100 / 100 | 5.72 | 5 | 15.44 | 2.32 | 2621.3 | 15140 | 5285 | 5735 | 92% | 7% | 0% | 0% | 0% | 0% |

**A | new-subjects | snapshot-memo | memory**

| point | Nc / Vc / Ne / Nd / Nf | vault MB | claim items | total s | doc item s | ms/claim item | entries/claim item | reads/claim item | KB read/claim item | #1 read | #1 cpu | #3 cohort | #4 resolve | #6 exist | #7 retract |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| claims=0 | 0 / 0 / 0 / 0 / 0 | 0.00 | 50 | 0.25 | 0.01 | 3.9 | 103 | 2 | 2 | 11% | 34% | 4% | 13% | 1% | 0% |
| claims=100 | 100 / 100 / 52 / 2 / 2 | 0.14 | 50 | 0.39 | 0.03 | 5.8 | 1133 | 13 | 6 | 7% | 50% | 15% | 16% | 0% | 0% |
| claims=1000 | 1000 / 1000 / 70 / 20 / 20 | 1.16 | 50 | 3.25 | 0.84 | 45.7 | 4320 | 16 | 8 | 26% | 62% | 3% | 4% | 0% | 0% |
| claims=5000 | 5000 / 5000 / 150 / 100 / 100 | 5.72 | 50 | 30.87 | 18.47 | 240.1 | 20051 | 32 | 14 | 60% | 35% | 1% | 1% | 0% | 0% |

**A | new-subjects | snapshot-memo | fs**

| point | Nc / Vc / Ne / Nd / Nf | vault MB | claim items | total s | doc item s | ms/claim item | entries/claim item | reads/claim item | KB read/claim item | #1 read | #1 cpu | #3 cohort | #4 resolve | #6 exist | #7 retract |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| claims=0 | 0 / 0 / 0 / 0 / 0 | 0.00 | 50 | 0.22 | 0.01 | 3.7 | 103 | 2 | 2 | 8% | 21% | 3% | 9% | 0% | 0% |
| claims=100 | 100 / 100 / 52 / 2 / 2 | 0.14 | 50 | 0.65 | 0.06 | 8.8 | 1133 | 13 | 6 | 12% | 26% | 21% | 22% | 0% | 0% |
| claims=1000 | 1000 / 1000 / 70 / 20 / 20 | 1.16 | 50 | 6.58 | 3.67 | 53.4 | 4320 | 16 | 8 | 57% | 26% | 4% | 4% | 0% | 0% |
| claims=5000 | 5000 / 5000 / 150 / 100 / 100 | 5.72 | 5 | 95.61 | 94.19 | 266.8 | 18846 | 32 | 14 | 98% | 1% | 0% | 0% | 0% | 0% |

**A | new-subjects | both | memory**

| point | Nc / Vc / Ne / Nd / Nf | vault MB | claim items | total s | doc item s | ms/claim item | entries/claim item | reads/claim item | KB read/claim item | #1 read | #1 cpu | #3 cohort | #4 resolve | #6 exist | #7 retract |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| claims=0 | 0 / 0 / 0 / 0 / 0 | 0.00 | 50 | 0.12 | 0.00 | 2.0 | 54 | 2 | 2 | 8% | 48% | 3% | 8% | 1% | 0% |
| claims=100 | 100 / 100 / 52 / 2 / 2 | 0.14 | 50 | 0.29 | 0.01 | 4.9 | 265 | 13 | 6 | 7% | 64% | 8% | 9% | 0% | 0% |
| claims=1000 | 1000 / 1000 / 70 / 20 / 20 | 1.16 | 50 | 2.69 | 0.21 | 48.5 | 2069 | 16 | 8 | 9% | 82% | 1% | 2% | 0% | 0% |
| claims=5000 | 5000 / 5000 / 150 / 100 / 100 | 5.72 | 50 | 13.60 | 2.88 | 211.4 | 10086 | 32 | 14 | 21% | 73% | 1% | 1% | 0% | 0% |

**A | new-subjects | both | fs**

| point | Nc / Vc / Ne / Nd / Nf | vault MB | claim items | total s | doc item s | ms/claim item | entries/claim item | reads/claim item | KB read/claim item | #1 read | #1 cpu | #3 cohort | #4 resolve | #6 exist | #7 retract |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| claims=0 | 0 / 0 / 0 / 0 / 0 | 0.00 | 50 | 0.18 | 0.00 | 3.2 | 54 | 2 | 2 | 8% | 25% | 1% | 7% | 0% | 0% |
| claims=100 | 100 / 100 / 52 / 2 / 2 | 0.14 | 50 | 0.45 | 0.02 | 7.6 | 265 | 13 | 6 | 10% | 44% | 5% | 10% | 0% | 0% |
| claims=1000 | 1000 / 1000 / 70 / 20 / 20 | 1.16 | 50 | 2.62 | 0.17 | 47.5 | 2069 | 16 | 8 | 13% | 67% | 1% | 3% | 0% | 0% |
| claims=5000 | 5000 / 5000 / 150 / 100 / 100 | 5.72 | 5 | 3.83 | 2.61 | 241.7 | 10058 | 32 | 14 | 64% | 30% | 1% | 0% | 0% | 0% |

**B | new-subjects | none | memory**

| point | Nc / Vc / Ne / Nd / Nf | vault MB | claim items | total s | doc item s | ms/claim item | entries/claim item | reads/claim item | KB read/claim item | #1 read | #1 cpu | #3 cohort | #4 resolve | #6 exist | #7 retract |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| fragments=0 | 0 / 0 / 0 / 0 / 0 | 0.00 | 50 | 0.24 | 0.00 | 4.4 | 1104 | 33 | 35 | 51% | 27% | 2% | 4% | 0% | 0% |
| fragments=1000 | 0 / 0 / 5 / 5 / 1000 | 0.41 | 50 | 0.34 | 0.01 | 6.5 | 1333 | 44 | 440 | 65% | 20% | 2% | 3% | 0% | 0% |
| fragments=10000 | 0 / 0 / 50 / 50 / 10000 | 4.26 | 50 | 1.61 | 0.07 | 29.4 | 8036 | 143 | 4295 | 79% | 10% | 4% | 4% | 0% | 0% |
| fragments=50000 | 0 / 0 / 250 / 250 / 50000 | 21.72 | 50 | 13.06 | 0.52 | 235.8 | 145628 | 583 | 21773 | 83% | 4% | 7% | 6% | 0% | 0% |

**B | new-subjects | none | fs**

| point | Nc / Vc / Ne / Nd / Nf | vault MB | claim items | total s | doc item s | ms/claim item | entries/claim item | reads/claim item | KB read/claim item | #1 read | #1 cpu | #3 cohort | #4 resolve | #6 exist | #7 retract |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| fragments=0 | 0 / 0 / 0 / 0 / 0 | 0.00 | 50 | 0.51 | 0.00 | 9.7 | 1104 | 33 | 35 | 59% | 14% | 1% | 3% | 0% | 0% |
| fragments=1000 | 0 / 0 / 5 / 5 / 1000 | 0.41 | 50 | 0.64 | 0.01 | 12.0 | 1333 | 44 | 440 | 65% | 11% | 2% | 4% | 0% | 0% |
| fragments=10000 | 0 / 0 / 50 / 50 / 10000 | 4.26 | 50 | 3.06 | 0.10 | 55.7 | 8036 | 143 | 4295 | 78% | 5% | 5% | 5% | 0% | 0% |
| fragments=50000 | 0 / 0 / 250 / 250 / 50000 | 21.72 | 50 | 34.28 | 1.22 | 611.9 | 145628 | 583 | 21773 | 82% | 2% | 9% | 7% | 0% | 0% |

**C | existing-subjects | none | memory**

| point | Nc / Vc / Ne / Nd / Nf | vault MB | claim items | total s | doc item s | ms/claim item | entries/claim item | reads/claim item | KB read/claim item | #1 read | #1 cpu | #3 cohort | #4 resolve | #6 exist | #7 retract |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| entities=10 | 1000 / 1000 / 30 / 20 / 20 | 1.14 | 50 | 46.12 | 0.89 | 904.0 | 1060698 | 1077 | 1171 | 95% | 5% | 0% | 0% | 0% | 0% |
| entities=100 | 1000 / 1000 / 120 / 20 / 20 | 1.19 | 50 | 48.79 | 1.02 | 954.7 | 1074828 | 1167 | 1224 | 95% | 5% | 0% | 0% | 0% | 0% |
| entities=1000 | 1000 / 1000 / 1020 / 20 / 20 | 1.62 | 50 | 104.55 | 3.10 | 2027.3 | 2107128 | 2067 | 1655 | 97% | 2% | 1% | 0% | 0% | 0% |

**C | existing-subjects | none | fs**

| point | Nc / Vc / Ne / Nd / Nf | vault MB | claim items | total s | doc item s | ms/claim item | entries/claim item | reads/claim item | KB read/claim item | #1 read | #1 cpu | #3 cohort | #4 resolve | #6 exist | #7 retract |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| entities=10 | 1000 / 1000 / 30 / 20 / 20 | 1.14 | 50 | 193.48 | 3.71 | 3794.5 | 1060698 | 1077 | 1171 | 98% | 1% | 0% | 0% | 0% | 0% |
| entities=100 | 1000 / 1000 / 120 / 20 / 20 | 1.19 | 50 | 191.32 | 3.61 | 3753.0 | 1074828 | 1167 | 1224 | 98% | 1% | 0% | 0% | 0% | 0% |
| entities=1000 | 1000 / 1000 / 1020 / 20 / 20 | 1.62 | 50 | 381.25 | 11.59 | 7389.0 | 2107128 | 2067 | 1655 | 98% | 1% | 1% | 0% | 0% | 0% |

**C | new-subjects | none | memory**

| point | Nc / Vc / Ne / Nd / Nf | vault MB | claim items | total s | doc item s | ms/claim item | entries/claim item | reads/claim item | KB read/claim item | #1 read | #1 cpu | #3 cohort | #4 resolve | #6 exist | #7 retract |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| entities=10 | 1000 / 1000 / 30 / 20 / 20 | 1.14 | 50 | 49.99 | 0.88 | 980.9 | 1061388 | 1089 | 1177 | 95% | 4% | 0% | 0% | 0% | 0% |
| entities=100 | 1000 / 1000 / 120 / 20 / 20 | 1.19 | 50 | 48.33 | 0.80 | 945.5 | 1079478 | 1197 | 1237 | 95% | 4% | 1% | 0% | 0% | 0% |
| entities=1000 | 1000 / 1000 / 1020 / 20 / 20 | 1.62 | 50 | 134.63 | 3.15 | 2384.4 | 2329578 | 2277 | 1753 | 79% | 2% | 10% | 9% | 0% | 0% |

**C | new-subjects | none | fs**

| point | Nc / Vc / Ne / Nd / Nf | vault MB | claim items | total s | doc item s | ms/claim item | entries/claim item | reads/claim item | KB read/claim item | #1 read | #1 cpu | #3 cohort | #4 resolve | #6 exist | #7 retract |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| entities=10 | 1000 / 1000 / 30 / 20 / 20 | 1.14 | 50 | 198.34 | 3.95 | 3885.5 | 1061388 | 1089 | 1177 | 98% | 1% | 0% | 0% | 0% | 0% |
| entities=100 | 1000 / 1000 / 120 / 20 / 20 | 1.19 | 50 | 197.33 | 3.69 | 3860.1 | 1079478 | 1197 | 1237 | 98% | 1% | 0% | 0% | 0% | 0% |
| entities=1000 | 1000 / 1000 / 1020 / 20 / 20 | 1.62 | 50 | 465.33 | 11.59 | 8319.1 | 2329578 | 2277 | 1753 | 82% | 1% | 9% | 8% | 0% | 0% |

**D | new-subjects | none | memory**

| point | Nc / Vc / Ne / Nd / Nf | vault MB | claim items | total s | doc item s | ms/claim item | entries/claim item | reads/claim item | KB read/claim item | #1 read | #1 cpu | #3 cohort | #4 resolve | #6 exist | #7 retract |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| versions/claim=1 | 500 / 500 / 60 / 10 / 10 | 0.59 | 50 | 13.42 | 0.24 | 261.5 | 285888 | 615 | 629 | 89% | 9% | 1% | 1% | 0% | 0% |
| versions/claim=3 | 500 / 1500 / 80 / 30 / 30 | 1.95 | 50 | 40.48 | 0.74 | 791.7 | 825108 | 1659 | 1996 | 91% | 8% | 0% | 0% | 0% | 0% |
| versions/claim=10 | 500 / 5000 / 150 / 100 / 100 | 8.88 | 50 | 130.15 | 2.59 | 2543.9 | 2757738 | 5313 | 8928 | 91% | 8% | 0% | 0% | 0% | 0% |

**D | new-subjects | none | fs**

| point | Nc / Vc / Ne / Nd / Nf | vault MB | claim items | total s | doc item s | ms/claim item | entries/claim item | reads/claim item | KB read/claim item | #1 read | #1 cpu | #3 cohort | #4 resolve | #6 exist | #7 retract |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| versions/claim=1 | 500 / 500 / 60 / 10 / 10 | 0.59 | 50 | 54.74 | 0.93 | 1071.2 | 285888 | 615 | 629 | 96% | 2% | 0% | 0% | 0% | 0% |
| versions/claim=3 | 500 / 1500 / 80 / 30 / 30 | 1.95 | 50 | 170.00 | 3.00 | 3332.6 | 825108 | 1659 | 1996 | 97% | 2% | 0% | 0% | 0% | 0% |
| versions/claim=10 | 500 / 5000 / 150 / 100 / 100 | 8.88 | 50 | 510.30 | 9.73 | 9993.5 | 2757738 | 5313 | 8928 | 97% | 2% | 0% | 0% | 0% | 0% |

**E | re-ingest | none | memory**

| point | Nc / Vc / Ne / Nd / Nf | vault MB | claim items | total s | doc item s | ms/claim item | entries/claim item | reads/claim item | KB read/claim item | #1 read | #1 cpu | #3 cohort | #4 resolve | #6 exist | #7 retract |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| claims=0 | 50 / 50 / 11 / 1 / 10 | 0.06 | 50 | 0.70 | 0.01 | 13.1 | 4588 | 88 | 91 | 69% | 19% | 0% | 1% | 0% | 1% |
| claims=100 | 150 / 150 / 63 / 3 / 12 | 0.20 | 50 | 2.41 | 0.04 | 46.2 | 32067 | 242 | 227 | 83% | 12% | 0% | 0% | 0% | 1% |
| claims=1000 | 1050 / 1050 / 81 / 21 / 30 | 1.22 | 50 | 49.92 | 0.94 | 960.5 | 1145421 | 1178 | 1248 | 94% | 4% | 0% | 0% | 0% | 2% |
| claims=5000 | 5050 / 5050 / 161 / 101 / 110 | 5.78 | 50 | 1030.28 | 18.95 | 19840.1 | 25709341 | 5338 | 5811 | 97% | 1% | 0% | 0% | 0% | 2% |

**E | re-ingest | none | fs**

| point | Nc / Vc / Ne / Nd / Nf | vault MB | claim items | total s | doc item s | ms/claim item | entries/claim item | reads/claim item | KB read/claim item | #1 read | #1 cpu | #3 cohort | #4 resolve | #6 exist | #7 retract |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| claims=0 | 50 / 50 / 11 / 1 / 10 | 0.06 | 50 | 1.62 | 0.03 | 28.8 | 4588 | 88 | 91 | 74% | 8% | 0% | 1% | 0% | 1% |
| claims=100 | 150 / 150 / 63 / 3 / 12 | 0.20 | 50 | 7.03 | 0.10 | 133.4 | 32067 | 242 | 227 | 89% | 4% | 0% | 0% | 0% | 1% |
| claims=1000 | 1050 / 1050 / 81 / 21 / 30 | 1.22 | 50 | 215.29 | 3.90 | 4135.2 | 1145421 | 1178 | 1248 | 97% | 1% | 0% | 0% | 0% | 2% |
| claims=5000 | 5005 / 5005 / 152 / 101 / 101 | 5.73 | 5 | 672.03 | 100.11 | 93397.6 | 25139681 | 5261 | 5729 | 84% | 0% | 0% | 0% | 0% | 16% |

**E | re-ingest | listing-cache | memory**

| point | Nc / Vc / Ne / Nd / Nf | vault MB | claim items | total s | doc item s | ms/claim item | entries/claim item | reads/claim item | KB read/claim item | #1 read | #1 cpu | #3 cohort | #4 resolve | #6 exist | #7 retract |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| claims=0 | 50 / 50 / 11 / 1 / 10 | 0.06 | 50 | 0.44 | 0.01 | 8.1 | 128 | 88 | 91 | 55% | 30% | 0% | 1% | 0% | 1% |
| claims=100 | 150 / 150 / 63 / 3 / 12 | 0.20 | 50 | 1.13 | 0.02 | 21.4 | 332 | 242 | 227 | 66% | 26% | 0% | 1% | 0% | 1% |
| claims=1000 | 1050 / 1050 / 81 / 21 / 30 | 1.22 | 50 | 12.22 | 0.23 | 233.0 | 2168 | 1178 | 1248 | 80% | 16% | 0% | 0% | 0% | 2% |

**E | re-ingest | listing-cache | fs**

| point | Nc / Vc / Ne / Nd / Nf | vault MB | claim items | total s | doc item s | ms/claim item | entries/claim item | reads/claim item | KB read/claim item | #1 read | #1 cpu | #3 cohort | #4 resolve | #6 exist | #7 retract |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| claims=0 | 50 / 50 / 11 / 1 / 10 | 0.06 | 50 | 0.63 | 0.01 | 10.5 | 128 | 88 | 91 | 49% | 21% | 0% | 2% | 0% | 0% |
| claims=100 | 150 / 150 / 63 / 3 / 12 | 0.20 | 50 | 1.49 | 0.02 | 26.9 | 332 | 242 | 227 | 64% | 20% | 0% | 1% | 0% | 1% |
| claims=1000 | 1050 / 1050 / 81 / 21 / 30 | 1.22 | 50 | 11.40 | 0.26 | 211.1 | 2168 | 1178 | 1248 | 74% | 18% | 0% | 0% | 0% | 1% |

**E | re-ingest | snapshot-memo | memory**

| point | Nc / Vc / Ne / Nd / Nf | vault MB | claim items | total s | doc item s | ms/claim item | entries/claim item | reads/claim item | KB read/claim item | #1 read | #1 cpu | #3 cohort | #4 resolve | #6 exist | #7 retract |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| claims=0 | 50 / 50 / 11 / 1 / 10 | 0.06 | 50 | 0.22 | 0.01 | 3.5 | 170 | 2 | 2 | 6% | 59% | 0% | 3% | 0% | 3% |
| claims=100 | 150 / 150 / 63 / 3 / 12 | 0.20 | 50 | 0.50 | 0.04 | 8.0 | 468 | 2 | 2 | 8% | 69% | 0% | 2% | 0% | 5% |
| claims=1000 | 1050 / 1050 / 81 / 21 / 30 | 1.22 | 50 | 4.02 | 0.91 | 42.2 | 3150 | 2 | 2 | 23% | 48% | 0% | 0% | 0% | 22% |
| claims=5000 | 5050 / 5050 / 161 / 101 / 110 | 5.78 | 50 | 54.96 | 20.21 | 287.7 | 15072 | 2 | 2 | 37% | 24% | 0% | 0% | 0% | 36% |

**E | re-ingest | snapshot-memo | fs**

| point | Nc / Vc / Ne / Nd / Nf | vault MB | claim items | total s | doc item s | ms/claim item | entries/claim item | reads/claim item | KB read/claim item | #1 read | #1 cpu | #3 cohort | #4 resolve | #6 exist | #7 retract |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| claims=0 | 50 / 50 / 11 / 1 / 10 | 0.06 | 50 | 0.41 | 0.02 | 5.0 | 170 | 2 | 2 | 8% | 30% | 0% | 3% | 0% | 5% |
| claims=100 | 150 / 150 / 63 / 3 / 12 | 0.20 | 50 | 0.83 | 0.11 | 9.8 | 468 | 2 | 2 | 17% | 34% | 0% | 2% | 0% | 10% |
| claims=1000 | 1050 / 1050 / 81 / 21 / 30 | 1.22 | 50 | 10.77 | 3.62 | 56.4 | 3150 | 2 | 2 | 35% | 19% | 0% | 0% | 0% | 36% |
| claims=5000 | 5005 / 5005 / 152 / 101 / 101 | 5.73 | 5 | 185.02 | 93.34 | 292.1 | 14055 | 2 | 2 | 50% | 1% | 0% | 0% | 0% | 49% |

**E | re-ingest | both | memory**

| point | Nc / Vc / Ne / Nd / Nf | vault MB | claim items | total s | doc item s | ms/claim item | entries/claim item | reads/claim item | KB read/claim item | #1 read | #1 cpu | #3 cohort | #4 resolve | #6 exist | #7 retract |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| claims=0 | 50 / 50 / 11 / 1 / 10 | 0.06 | 50 | 0.20 | 0.01 | 3.4 | 55 | 2 | 2 | 6% | 64% | 0% | 4% | 0% | 1% |
| claims=100 | 150 / 150 / 63 / 3 / 12 | 0.20 | 50 | 0.45 | 0.02 | 7.7 | 157 | 2 | 2 | 6% | 76% | 0% | 2% | 0% | 2% |
| claims=1000 | 1050 / 1050 / 81 / 21 / 30 | 1.22 | 50 | 3.03 | 0.22 | 50.1 | 1076 | 2 | 2 | 8% | 78% | 0% | 0% | 0% | 7% |
| claims=5000 | 5050 / 5050 / 161 / 101 / 110 | 5.78 | 50 | 22.22 | 3.65 | 300.3 | 5157 | 2 | 2 | 16% | 66% | 0% | 0% | 0% | 14% |

**E | re-ingest | both | fs**

| point | Nc / Vc / Ne / Nd / Nf | vault MB | claim items | total s | doc item s | ms/claim item | entries/claim item | reads/claim item | KB read/claim item | #1 read | #1 cpu | #3 cohort | #4 resolve | #6 exist | #7 retract |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| claims=0 | 50 / 50 / 11 / 1 / 10 | 0.06 | 50 | 0.38 | 0.01 | 5.5 | 55 | 2 | 2 | 8% | 36% | 0% | 4% | 0% | 1% |
| claims=100 | 150 / 150 / 63 / 3 / 12 | 0.20 | 50 | 0.63 | 0.04 | 9.2 | 157 | 2 | 2 | 11% | 47% | 0% | 3% | 0% | 2% |
| claims=1000 | 1050 / 1050 / 81 / 21 / 30 | 1.22 | 50 | 3.45 | 0.23 | 54.0 | 1076 | 2 | 2 | 11% | 66% | 0% | 1% | 0% | 4% |
| claims=5000 | 5005 / 5005 / 152 / 101 / 101 | 5.73 | 5 | 6.78 | 2.73 | 285.8 | 5029 | 2 | 2 | 38% | 22% | 0% | 0% | 0% | 37% |

**Embed control (A, 1 000 claims, memory, embed-on-write OFF):** unpatched 45.20 s (claim item 884 ms);
both patches 2.15 s (claim item 38 ms). With embedding on, the same rows are 47.77 s / 2.69 s.

**Seed curve (accelerated by both patches, so it shows the fixed system, not the shipped one):** 5 000
claims in 100 seed documents took 643 s and 551 s in the two 5 000-claim runs. The 1 000-claim seeds took
25–136 s, depending on the entity pool.

## Fidelity

Run 6 (`--arms A,E --claims 0,100,1000 --patches none,listing-cache,snapshot-memo,both --seed-check on`,
deterministic clocks). The runner's `fidelity.md` compares stored-shape counts and total bytes:

- seed A claims=0: accelerated vs unaccelerated: identical stored shape
- seed A claims=100: accelerated vs unaccelerated: identical stored shape
- seed A claims=1000: accelerated vs unaccelerated: identical stored shape
- probe A claims=0 new-subjects memory: listing-cache vs none: identical stored shape
- probe A claims=0 new-subjects memory: snapshot-memo vs none: identical stored shape
- probe A claims=0 new-subjects memory: both vs none: identical stored shape
- probe A claims=0 new-subjects fs: listing-cache vs none: identical stored shape
- probe A claims=0 new-subjects fs: snapshot-memo vs none: identical stored shape
- probe A claims=0 new-subjects fs: both vs none: identical stored shape
- probe E claims=0 re-ingest memory: listing-cache vs none: identical stored shape
- probe E claims=0 re-ingest memory: snapshot-memo vs none: identical stored shape
- probe E claims=0 re-ingest memory: both vs none: identical stored shape
- probe E claims=0 re-ingest fs: listing-cache vs none: identical stored shape
- probe E claims=0 re-ingest fs: snapshot-memo vs none: identical stored shape
- probe E claims=0 re-ingest fs: both vs none: identical stored shape
- probe A claims=100 new-subjects memory: listing-cache vs none: identical stored shape
- probe A claims=100 new-subjects memory: snapshot-memo vs none: identical stored shape
- probe A claims=100 new-subjects memory: both vs none: identical stored shape
- probe A claims=100 new-subjects fs: listing-cache vs none: identical stored shape
- probe A claims=100 new-subjects fs: snapshot-memo vs none: identical stored shape
- probe A claims=100 new-subjects fs: both vs none: identical stored shape
- probe E claims=100 re-ingest memory: listing-cache vs none: identical stored shape
- probe E claims=100 re-ingest memory: snapshot-memo vs none: identical stored shape
- probe E claims=100 re-ingest memory: both vs none: identical stored shape
- probe E claims=100 re-ingest fs: listing-cache vs none: identical stored shape
- probe E claims=100 re-ingest fs: snapshot-memo vs none: identical stored shape
- probe E claims=100 re-ingest fs: both vs none: identical stored shape
- probe A claims=1000 new-subjects memory: listing-cache vs none: identical stored shape
- probe A claims=1000 new-subjects memory: snapshot-memo vs none: identical stored shape
- probe A claims=1000 new-subjects memory: both vs none: identical stored shape
- probe A claims=1000 new-subjects fs: listing-cache vs none: identical stored shape
- probe A claims=1000 new-subjects fs: snapshot-memo vs none: identical stored shape
- probe A claims=1000 new-subjects fs: both vs none: identical stored shape
- probe E claims=1000 re-ingest memory: listing-cache vs none: identical stored shape
- probe E claims=1000 re-ingest memory: snapshot-memo vs none: identical stored shape
- probe E claims=1000 re-ingest memory: both vs none: identical stored shape
- probe E claims=1000 re-ingest fs: listing-cache vs none: identical stored shape
- probe E claims=1000 re-ingest fs: snapshot-memo vs none: identical stored shape
- probe E claims=1000 re-ingest fs: both vs none: identical stored shape
