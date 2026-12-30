# Benchmarks

Measured numbers for the performance claims in the spec. CI runs the same benchmarks on every pull request that changes the C++ code and reports them without gating on them (shared runners are too noisy for thresholds), so this document holds the reference measurements.

## How to run

```sh
CC=gcc-14 CXX=g++-14 cmake --preset benchmark && cmake --build --preset benchmark
build/benchmark/bench/fft_benchmark --benchmark_repetitions=10 --benchmark_enable_random_interleaving=true --benchmark_report_aggregates_only=true
build/benchmark/bench/ring_buffer_benchmark --benchmark_repetitions=10 --benchmark_enable_random_interleaving=true --benchmark_report_aggregates_only=true
```

The `benchmark` preset is a Release build with the vcpkg `benchmarks` feature, which adds Google Benchmark. KissFFT is a reference for comparison only; OpenScope never links it outside `bench/`.

CI runs every `bench/*_benchmark` target on every such pull request and uploads each one's output as text and JSON in the `benchmark-results` artifact. A new benchmark is picked up by its `_benchmark` name once it is in the `benchmark` build preset.

## Every benchmark

All five Google Benchmarks in `bench/`, with the headline number from the machine in the next section (median CPU time of 10 repetitions, unless noted; the full tables are in each benchmark's section):

| Benchmark | Binary | What it times | Measured |
|---|---|---|---|
| `BM_OpenScopeFft` | `fft_benchmark` | our radix-2 complex FFT plus the input copy, 4K to 1M points | 60 µs (4K) to 66.7 ms (1M) |
| `BM_InputCopy` | `fft_benchmark` | the input copy alone | 1.3 µs (4K) to 1.08 ms (1M) |
| `BM_KissFft` | `fft_benchmark` | KissFFT 131.2.0 on the same input | 39 µs (4K) to 60.8 ms (1M) |
| `BM_MagnitudeSpectrum` | `fft_benchmark` | everything `FFT:DATA?` computes for one capture | 162 µs (4K) to 91.7 ms (1M) |
| `BM_SpscRingBufferThroughput` | `ring_buffer_benchmark` | items handed from one thread to another through `SpscRingBuffer`, 16 to 4096 slots | 24.5 ns (16 slots) to 10.8 ns (4096), wall time per item |

`live_run` is not a Google Benchmark (it runs in real time and prints drop counts). The same CI job runs it once, for 20 s at 4 channels x 1M points, after the Google Benchmarks and reports its table the same way; its section is below.

## FFT against KissFFT

`bench/fft_benchmark.cpp` times four things at record lengths of 4K, 16K, 64K, 256K and 1M samples:

- `BM_OpenScopeFft`: our radix-2 complex FFT (`openscope::Fft::transform`), twiddles computed once outside the loop. It transforms in place, so each iteration also copies the N-point input back, which KissFFT does not have to do.
- `BM_InputCopy`: that copy alone.
- `BM_KissFft`: KissFFT 131.2.0's complex double transform (`kiss_fft`), its plan made once outside the loop.
- `BM_MagnitudeSpectrum`: everything `FFT:DATA?` computes for one capture under the Blackman-Harris window: twiddles, window, transform and dB levels.

Both FFTs take the same double-precision complex input (a real signal with zero imaginary parts).

### Build flags

Both FFTs are compiled by this project's `benchmark` preset (`bench/CMakeLists.txt`), so they differ only in the algorithm:

| | Compiler | Flags |
|---|---|---|
| OpenScope FFT (`src/openscope/fft.cpp`) | g++-14 (14.2.0) | `-O3 -DNDEBUG` |
| KissFFT (`kiss_fft.c` from the 131.2.0 release, `kiss_fft_scalar=double`) | gcc-14 (14.2.0) | `-O3 -DNDEBUG` |

Neither side uses `-ffast-math`. KissFFT's own CMake project and the vcpkg `kissfft` package do add `-ffast-math` and build with the system C compiler (gcc 13.3 in the image), so a number from that package is not comparable with ours.

### Machine

Measured 2026-11-22 on an Intel Core i7-9700F (8 cores, 3.0 GHz, 32 KiB L1d and 256 KiB L2 per core, 12 MiB L3) under Windows 11, in the `openscope-dev:24.04` container on Docker Desktop (WSL2 kernel 6.18.58.1, no CPU limit on the container, so all 8 CPUs), release build (`benchmark` preset, g++-14 14.2.0 `-O3 -DNDEBUG`). The machine was otherwise idle: the load average was 1.2 to 1.9 on 8 cores. Numbers from a run on 2026-11-21 under a load of about 6 were slower by 55 to 94 % in the KissFFT (256K, 1M) and ring buffer (4096 slots) rows, for example 21 ns against 10.8 ns for the ring buffer, so a shared machine moves them a lot.

Median of 10 repetitions with random interleaving (repetitions of the different benchmarks alternate, so load drift hits both sides alike), CPU time. The coefficient of variation between repetitions was 1.2 to 5.5 % for ours, 1.9 to 7.1 % for KissFFT and 1.2 to 5.3 % for the copy, so ratios closer than about 1.1 do not separate.

| Record length | OpenScope FFT | KissFFT | OpenScope / KissFFT | `BM_InputCopy` | `FFT:DATA?` spectrum |
|---|---|---|---|---|---|
| 4K (4096) | 60 µs | 39 µs | 1.6 | 1.3 µs | 162 µs |
| 16K (16384) | 311 µs | 216 µs | 1.4 | 6.8 µs | 720 µs |
| 64K (65536) | 1.76 ms | 1.05 ms | 1.7 | 31 µs | 3.4 ms |
| 256K (262144) | 8.7 ms | 7.6 ms | 1.1 | 175 µs | 15.3 ms |
| 1M (1048576) | 66.7 ms | 60.8 ms | 1.1 | 1.08 ms | 91.7 ms |

What the table shows:

- Up to 64K samples our FFT took 1.4 to 1.7 times as long as KissFFT. At 256K and 1M it took 1.1 times as long, about the run-to-run spread, so a difference is not claimed there.
- The in-place copy is 1.6 to 2.2 % of our transform time at every size, so it does not explain the gap.
- Time per point grew with size for both FFTs (per N log2 N, from about 1.2 ns at 4K to 3.2 ns at 1M for ours), so a single O(N log N) coefficient would describe only part of the range. No complexity fit is reported.

Not measured, so only hypotheses: that KissFFT's radix-4 butterflies need fewer passes and so lead at the sizes that fit in cache, and that the growth in time per point is memory traffic once the data outgrows the caches.

### Against NFR-4

The whole `FFT:DATA?` spectrum on a 1M-sample capture took 92 ms (median of 10 repetitions; no p95 was measured), well above the 20 ms p95 target NFR-4 sets for measurement queries. KissFFT's transform alone took 61 ms at that size, so swapping the transform would not reach the target. What would bring it closer has not been measured: ideas are a real-input FFT (half the work), twiddles and window cached per record length, and less memory traffic. Nobody has tried them yet.

## SCPI latency (NFR-4)

`python/tests/integration/test_latency.py` starts the engine and times SCPI commands over a raw TCP socket on loopback, each from just before it is sent to when its reply has arrived. NFR-4 asks for a setter p95 under 5 ms and a measurement query on a 1M-sample record p95 under 20 ms. In CI the same tests run on every pull request that changes the C++ code or the Python client (release engines, x64 and arm64) but assert only ceilings of 50 ms, 100 ms and 2 s, so a shared runner cannot fail them; the numbers here are from the machine below.

```sh
cd python && OPENSCOPE_ENGINE_PATH=../build/release/src/openscope-engine pytest -m latency -s
```

- **Setter**: 10 000 × `SOUR1:FREQ 1000` through `openscope-client`, which sends `SYST:ERR?` behind each line and reads its reply: one round trip per setter, as a script sees it. Each one drops the capture in progress, as every setting does.
- **Measurement on a 1M-sample record**: one capture of 1 048 576 samples taken with `SINGle;*OPC?` (so it stays the latest capture), then 10 000 queries cycling through the ten `MEAS:<type>? CHAN1`, each alone on its line with no error check behind it (see the client note below). Results are cached per capture, and an untimed first round of the ten computes them, so all 10 000 timed queries read the cache.
- **First measurement of a fresh 1M-sample record**: the first query of each of the ten measurements on three fresh captures, 30 queries, each one computing its result. The first of the ten also finds top and base, which the others reuse. Thirty samples make a rough p95: `statistics.quantiles(n=100, method="inclusive")` puts it 0.55 of the way from the third-slowest to the second-slowest.

Measured 2026-11-22 on the Intel Core i7-9700F machine above (`openscope-dev:24.04` on Docker Desktop, WSL2 kernel 6.18.58.1, 8 CPUs), release engine (g++-14 `-O3 -DNDEBUG`), Python 3.12 client, with the machine otherwise idle (load average about 1.1). Three runs:

| | Count | Median | p95 | p99 | Worst |
|---|---|---|---|---|---|
| Setter | 10 000 | 0.085 to 0.096 ms | 0.119 to 0.144 ms | 0.143 to 0.200 ms | 0.58 to 8.97 ms |
| Measurement on a 1M-sample record (cached) | 10 000 | 0.076 ms | 0.112 to 0.114 ms | 0.129 to 0.136 ms | 0.46 to 0.54 ms |
| First measurement of a fresh 1M-sample record | 30 | 1.94 to 2.07 ms | 7.99 to 8.17 ms | 8.12 to 8.66 ms | 8.15 to 8.75 ms |

What the table shows: both NFR-4 targets held, by a wide margin. A setter's p95 was about 0.13 ms against 5 ms. A measurement query's p95 on a 1M-sample record was 0.11 ms from the cache and under 9 ms when it computes the result (the first measurement of a capture, which also finds top and base, takes about 8 ms; the other nine about 2 ms). These are loopback times on one machine with nothing else running; a network adds its round trip to each.

**Through `openscope-client`, a query takes about 0.1 ms.** The client sends `SYST:ERR?` behind every line, so a query's two replies leave the server back to back. Until bug #58 was fixed they took about 44 ms: the server did not set `TCP_NODELAY`, so Nagle's algorithm held the second reply until the client's delayed acknowledgement of the first arrived (setting `TCP_NODELAY` on the client's socket changed nothing). The server now sets `TCP_NODELAY` on the acceptor before it listens, and accepted sockets inherit it, as they do the keepalive options. `test_pipelined_replies_are_not_delayed` asserts the fix (median of 50 `*IDN?` through the client under 20 ms).

`*IDN?` through the client, 2 000 queries per run, three runs on the machine above (release engine, load average about 1):

| Path | Median | p95 | p99 | Worst |
|---|---|---|---|---|
| Raw socket (`OpenScope.connect`), before the fix | about 44 ms | not measured | not measured | not measured |
| Raw socket (`OpenScope.connect`) | 0.096 to 0.097 ms | 0.134 to 0.140 ms | 0.153 to 0.166 ms | 0.92 to 1.57 ms |
| PyVISA (`OpenScope.open_visa`, pyvisa-py) | 0.104 to 0.203 ms | 0.198 to 0.248 ms | 0.238 to 0.356 ms | 0.87 to 2.10 ms |

With the issue's reproducer (raw socket, median of 20): `*IDN?` then `SYST:ERR?` in one write took 44.06 ms before and 0.10 ms after; `*IDN?` alone 0.07 and 0.09 ms; a setter then `SYST:ERR?` 0.10 and 0.08 ms.

## Long-running stability (soak test)

`python/tests/integration/test_soak.py` runs the engine live while four clients use it at once: one takes Singles and checks each one's statistics and channel 1's frequency against its Generator (NFR-6), one reads waveforms, spectra and measurements of the latest capture, one changes settings and injects faults, and one connects, makes a mistake and disconnects over and over. It fails if any check fails (the first failure stops every client within a round and is reported at once), if the engine's resident memory grows by 32 MiB or more after the clients have warmed up (its first reading, 5 s in), if the engine's `stopping` log event counts any dropped block or discarded capture over the run (NFR-1; skipped samples are printed but not gated), or if the engine does not exit cleanly. It is not part of the pull-request run: `pytest` deselects it unless given `--soak`, whatever `-m` selects. Run it on a release engine (ASan holds freed memory in quarantine, which the memory check would count) with:

```sh
cd python && OPENSCOPE_ENGINE_PATH=../build/release/src/openscope-engine OPENSCOPE_SOAK_SECONDS=3600 pytest --soak -m soak -s
```

or from the Actions tab with the **Soak** workflow (`workflow_dispatch`, length in whole seconds from 1 to 18000, 3600 by default; the run is stopped 600 s past that length and its JUnit report uploaded either way). Its `runner` input picks the hosted runner: `ubuntu-24.04` (x86-64, the default) or `ubuntu-24.04-arm` (arm64). From the command line: `gh workflow run soak.yml -f seconds=3600 -f runner=ubuntu-24.04-arm`. The run's summary page shows the architecture (`uname -m`), the compiler, the acquisition the engine ran at (read back from it: 4 channels, 10 000 points at 1 MS/s), the rounds and memory line, the `stopping` event's live counters (`dropped_blocks`, `skipped_samples`, `discarded_captures`) and pytest's result, so an x86-64 and an arm64 run of the same length compare side by side.

One run of the default 600 s, on 2026-11-22 on the machine above (release engine), passed: 3 967 Singles, 4 471 reader rounds, 11 819 setting changes and 1 534 933 connections, with the engine's resident memory between 5.0 and 5.6 MiB throughout.

One hour-long run passed on a GitHub-hosted `ubuntu-24.04` runner: the Soak workflow with `seconds=3600` on `main` at de5e643 ([run 45084826659](https://github.com/Danie1Le/openscope/actions/runs/45084826659), 2026-11-22 23:45 to 2026-11-23 00:45 UTC, release engine built with g++-14), `1 passed, 559 deselected in 3600.49s`. Rounds per worker: 232 890 Singles, 5 226 002 reader rounds, 70 869 setting changes and 329 170 connections. Resident memory warmed up and at most: engine 6 040 and 6 192 KiB, the test itself 43 552 and 43 884 KiB, so neither grew by more than 0.4 MiB over the hour. That run predates the dropped-block check, so it did not record the live counters.

Two more hour-long runs, one on each architecture, passed on 2026-11-29: the Soak workflow with `seconds=3600` on `main` at 6e0ad18, release engine built with g++-14, the two jobs running side by side from 08:15 to 09:17 UTC (build included). The acquisition read back from the engine was 4 channels at a record length of 10 000 and 1 MS/s. Both recorded the live counters at stopping, and both were 0 for dropped blocks, skipped samples and discarded captures (NFR-1).

| | x86-64 | arm64 |
|---|---|---|
| Run | [46241732330](https://github.com/Danie1Le/openscope/actions/runs/46241732330) | [46241734476](https://github.com/Danie1Le/openscope/actions/runs/46241734476) |
| Runner | GitHub-hosted `ubuntu-24.04` (image 20261122.23.1) | GitHub-hosted `ubuntu-24.04-arm` (image 20261122.193.1) |
| pytest | `1 passed, 579 deselected in 3600.61s` | `1 passed, 579 deselected in 3600.67s` |
| Rounds per worker: Singles, reader rounds, setting changes, connections | 263 329, 6 542 898, 70 790, 328 760 | 242 984, 4 118 487, 70 309, 315 682 |
| Engine resident memory, warmed up and at most | 7 800 and 8 052 KiB | 6 996 and 7 192 KiB |
| Test resident memory, warmed up and at most | 43 804 and 44 124 KiB | 42 712 and 43 032 KiB |
| `dropped_blocks`, `skipped_samples`, `discarded_captures` at stopping | 0, 0, 0 | 0, 0, 0 |

The engine's resident memory grew by 252 KiB over the hour on x86-64 and by 196 KiB on arm64.

## SPSC ring buffer throughput

`bench/ring_buffer_benchmark.cpp` passes `std::uint64_t` items from a producer thread to a consumer thread through the ring buffer the live pipeline uses (`openscope::SpscRingBuffer`), with queues of 16, 256 and 4096 slots. The producer tries again whenever it finds the queue full, so the rate is the sustained hand-over rate between two cores; `full_per_item` is how many of those retries there were per item.

Measured 2026-11-22 on the machine above (Intel Core i7-9700F, `openscope-dev:24.04` on Docker Desktop, g++-14 `-O3 -DNDEBUG`), otherwise idle (load average 1.2 to 1.9). Median of 10 repetitions with random interleaving, wall time per item:

| Queue slots | Time per item | Items per second | `full_per_item` | CV of the rate |
|---|---|---|---|---|
| 16 | 24.5 ns | 41 M/s | 0.12 | 2.7 % |
| 256 | 22.8 ns | 44 M/s | 0.068 | 6.3 % |
| 4096 | 10.8 ns | 93 M/s | 0.016 | 12 % |

What the table shows: a hand-over took 11 to 25 ns, and fewer pushes found the queue full as it grew. The live pipeline is meant to hand over one sample block per millisecond at 1 MS/s, about 1000 blocks per second, so the queue is tens of thousands of times faster than it needs to be: the cost of a block is generating and assembling its samples, not passing it on.

Not measured, so only a hypothesis: that most of each hand-over is the two cores passing the indexes' and the slot's cache lines back and forth.

## Live mode at 4 channels x 1 MS/s (NFR-1)

`bench/live_run.cpp` runs the instrument live (`openscope::LivePipeline`) with all four channels enabled, each a 1 kHz sine with 10 mV RMS noise, at the `*RST` 1 MS/s or the sample rate given second, and the `*RST` record length of 10 000 or the one given third. Once a second it prints how far the latest capture reaches on the sample clock against the samples the wall clock has released, the skipped samples (released by the wall clock but never acquired, because acquisition fell more than one round behind), the dropped-block and discarded-capture counts, and the slowest `*IDN?` of that second, sent every 5 ms from the main thread while the pipeline runs:

```sh
build/benchmark/bench/live_run 60                # 1 MS/s
build/benchmark/bench/live_run 10 1E7            # 10 MS/s
build/benchmark/bench/live_run 20 1E6 1048576    # 1 MS/s, the longest record
```

Measured 2026-11-21 on the machine above (same container and build flags as the ring buffer), while other builds and tests shared the machine. Three 60-second runs at 1 MS/s:

| | Run 1 | Run 2 | Run 3 |
|---|---|---|---|
| Skipped samples | 0 | 0 | 0 |
| Dropped blocks | 0 | 1 (at about 35 s) | 0 |
| Captures discarded for spanning a dropped block | 0 | 1 | 0 |
| Latest capture's end behind the wall clock, sampled each second | 899 to 12 010 samples | 1 387 to 12 774 samples | 1 023 to 23 399 samples |
| Slowest `*IDN?` in any second | 0.08 ms | 0.51 ms | 2.39 ms |

What the table shows: NFR-1's target of zero dropped blocks at 4 channels x 1 MS/s held for runs 1 and 3 and missed by one block in run 2, all while other builds shared the machine; the capture that block would have split was discarded and counted, never published with a gap. Captures complete every 10 000 samples, so the latest capture's end trails the wall clock by up to one record length (10 ms) plus the time to acquire and process the block that completes it. Most seconds stayed under 13.1 ms; run 3 saw 21.0 and 23.4 ms in two separate seconds, and the lag did not grow over any run, so live mode kept pace with real time. These are three 60-second runs, not a soak test.

### Above what the machine sustains

Ten seconds at each sample rate, same setup:

| `ACQ:SRAT` | Wall-clock samples | Latest capture ends at | Skipped samples | Dropped blocks | Slowest `*IDN?` in any second |
|---|---|---|---|---|---|
| 1E7 | 100 017 000 | 43 919 977 | 47 409 383 | 0 | 0.06 ms |
| 1E8 | 1 000 436 604 | 44 619 675 | 870 357 048 | 0 | 0.06 ms |

What the table shows: this machine acquires about 4.4 M sample indexes per second on four noisy channels, so at 1E7 and above acquisition falls behind the wall clock every round. The pacer then skips what is over a round and counts it: at 1E8, 87 % of the samples the wall clock released were skipped, and the skipped count says so where the dropped-block count alone (0) would not. `*IDN?` stayed under 0.1 ms at these rates and under 2.4 ms in every run, because `Instrument::acquire` holds the Instrument's mutex only to take the indexes and a settings snapshot and samples outside it.

### At the longest record ([#71](https://github.com/Danie1Le/openscope/issues/71))

Running at the longest record, 1 048 576 points on all four channels, dropped blocks with no client at all. Where the time went, per completed capture, from a driver that acquires 1000-sample blocks (one 1 ms tick at 1 MS/s) and processes them on one thread with the release library (same machine and container as above, 2026-11-23, other agents' builds sharing the machine):

| Work on the processing thread | Time |
|---|---|
| `measure_all` of the capture (every measurement of every channel, for the statistics) | 111 to 122 ms |
| of which, for one channel (CH1): `find_levels` | 10.8 ms |
| of which, for one channel (CH1): FREQ, PER, DUTY (each finds its own edges) | 3.5 to 4.1 ms each |
| of which, for one channel (CH1): RIS, FALL | 2.0 to 2.2 ms each |
| of which, for one channel (CH1): VAV, VRMS | 1.1 ms each |
| Counting the results in the statistics (`MeasurementStatistics::add`) | 0.001 ms |
| Assembling any other block (`process` of a block that completes nothing) | 0.007 ms mean, 0.99 ms worst |
| Acquiring a block (`acquire(1000)`, on the acquisition thread) | 0.21 ms |

The ring buffer holds 64 blocks, about 64 ms at 1 MS/s, so the processing thread fell 50 ms or more behind at every capture: the blocks acquired meanwhile were dropped, and the capture that had just started was discarded. Measuring is about 11 % of the 1.05 s a capture takes to acquire, so the work keeps up on average and is only bursty: the fix moves it off the processing thread instead of enlarging the ring. The processing thread now publishes each capture, a Single's included, as it completes, and a measuring thread measures it and counts it in the statistics, through a queue of at most 64 captures and one longest four-channel capture of samples; processing waits for room (so the ring then drops, counted) rather than leave a capture uncounted. `MEAS:STAT?` waits until every capture published before it is counted, so a statistics query can take up to one capture's measuring time (about 115 ms at 4 x 1M) longer.

`live_run 20 1E6 1048576` (20 s each), before (`main` at 382bc40) and after the fix:

| | Before, this machine | Before, hosted runner | After, this machine | After, hosted runner |
|---|---|---|---|---|
| Dropped blocks | 330 | 294 | 0 | 0 |
| Captures discarded | 17 | 17 | 0 | 0 |
| Skipped samples | 0 | 0 | 0 | 0 |
| Slowest `*IDN?` in any second | 0.11 ms | 1.25 ms | 0.75 ms | 0.02 ms |

The hosted runner is the CI benchmark job's (`ubuntu-24.04`, 4 CPUs; an AMD EPYC 7763 for the run before, an Intel Xeon 6975P-C for the run after): the drops were not peculiar to this machine. `LiveLongestRecordTest` (release builds only) asserts no dropped block, no discarded capture and an exact statistics count over five such captures, with and without a client reading waveforms, measurements and statistics meanwhile; it passed 20 runs in a row of all four of its cases here.

Singles at the longest record: the processing thread used to measure a Single's capture itself before ending the Single, about 115 ms during which acquisition, still armed, filled and overflowed the ring. Five Singles at 4 x 1M (`SING;*OPC?;:MEAS:STAT? VPP,CHAN1`, release engine, no other client) dropped 43, 46 and 45 blocks in three runs, and one run also discarded a capture. With the Single's capture measured on the measuring thread too, the same three runs dropped and discarded nothing, so NFR-1 now holds for Singles at the longest record as well as for Running; `LiveLongestRecordTest` asserts it for three Singles.

Under TSan, `test_the_holdoff_spaces_the_trigger_events_of_captures` failed 31 of 48 runs before (12 loops of its 4 cases, twice: 31 both times) and 0 of 48 after. Its Single of a 100 000-point capture made the processing thread measure the Single's capture (110 ms under TSan) and then a second, stale capture assembled from the blocks acquired meanwhile (another 110 ms), so the first Running blocks after `RUN` overflowed the ring, the capture in progress was discarded and the trigger restarted, which cut a holdoff short. The processing thread now measures nothing in live mode, and a capture a command has discarded is never published, so never measured.

### Edges found once per signal ([#81](https://github.com/Danie1Le/openscope/issues/81))

FREQ, PER and DUTY each used to search a channel for whole cycles (two edge passes each), and RIS and FALL each searched it for edges: 8 passes over every channel of every capture. Each signal now finds them once, in 3 passes, and every measurement reads the shared figures. `measure_all` of one 4 x 1M capture (sine, square, triangle and ramp with 10 mV noise), timed 15 times on the release library (same machine and container as above, 2026-11-23, other builds sharing the machine):

| `measure_all` of 4 x 1M | Min | Median | Max |
|---|---|---|---|
| Before (`main` at d9ebe79) | 99.5 ms | 100.6 ms | 104.8 ms |
| After | 61.6 ms | 62.2 ms | 64.8 ms |

Every one of the 40 results (10 measurements on 4 channels) has the same status and the same bits before and after. `live_run 20 1E6 1048576` dropped no block and discarded no capture before or after.

## Live web display ([#91](https://github.com/Danie1Le/openscope/issues/91))

`web/e2e/live.spec.ts` runs the built web display in headless Chromium against the release engine, both on the same machine, and reads the numbers the page itself measures (`window.__openscopeMetrics`). The **Web display e2e** CI job runs it on every pull request that changes the C++ code or `web/` and prints the results to its step summary and its log. As with the other benchmarks, the numbers are reported, not gated. The test fails only on sanity bounds:

- no frames drawn, or a frame rate of 0;
- a delay that is not finite or below 0, or a clock offset that is not finite;
- settings read back without every channel on;
- the wall clock moving more than 5 ms against the monotonic clock (see Clock steps below);
- "Catch a glitch", pressed after the measurement and an `*RST`, not turning CH2 on, or not freezing a capture whose CH2 holds the whole 1.5 V, 20-sample spike. It is pressed 5 times with CH2 off and 5 times with CH2 on, each right after its own `*RST`, and 1 press of each 5 may miss. After each press CH2 is read over TCP as ASCII, every 250 ms for up to 1.5 s, and once the spike is found it is read again 100 ms later. The results list the sample where each press's spike starts, or null;
- the engine not exiting with status 0 (a crash shows as its signal).

A second test in the file, after the measurement, hides the page and checks that it asks for no waveform, stays connected and draws again once shown ([#131](https://github.com/Danie1Le/openscope/issues/131)). Headless Chromium never hides a page by itself, so the test sets `document.hidden` and sends `visibilitychange`.

```sh
CXX=g++-14 cmake --preset release && cmake --build --preset release --target openscope_engine_main
cd web && npm ci && npx playwright install --with-deps chromium   # the Playwright version package-lock.json pins
OPENSCOPE_ENGINE_PATH=$PWD/../build/release/src/openscope-engine npm run e2e   # writes e2e-results.json
```

How it measures:

- **Setup.** The engine runs with `--port 0 --ws-port 0 --ws-origin http://127.0.0.1:4173`. `vite preview` serves the page, which is opened at `?engine=ws://127.0.0.1:<port>` in a 1280 x 720 viewport.
  - The test switches CH2 to CH4 on through the page's own switches and keeps the other `*RST` acquisition settings.
  - It then reconnects, so the page's statistics start afresh, and waits for a frame before the measurement period begins.
  - At the end it reads the settings back over TCP: `ACQ:SRAT?;POIN?` and every channel's state.
- **Measurement period.** At least 30 s, timed on the test's monotonic clock. Past 30 s it goes on, checked each second, until it holds all 1000 delays the page keeps (see Percentiles), up to a cap of 120 s. So a slow display is measured for longer, not failed: below about 33 fps, 30 s holds fewer than 1000 frames.
  - Each display frame is one SCPI line, read as soon as the previous one is answered while the page is visible, as it is here: `SYST:CLOC?`, every channel's state, then `WAV:PRE?` and `WAV:DATA?` (float32) for each enabled channel.
  - The newest frame read is drawn on each `requestAnimationFrame`.
  - Frames drawn and frames the engine answered with an error are counted from the period's start.
- **Frame rate.** The average is the frames drawn in the period divided by its length. The final rate is the page's own reading at the end: frames per second over the last second of `requestAnimationFrame` timestamps.
- **End-to-end delay.** For each frame drawn: the browser's clock right after the draw calls (`performance.timeOrigin + performance.now()`), minus the engine's `SYST:CLOC?` stamp from the same line, moved onto the browser's clock by the clock offset.
  - The engine takes the stamp before it reads the waveforms. So the delay covers the engine reading them, the transfer, parsing, the wait for the next animation frame and the drawing.
- **Clock offset.** At connect the page sends 16 `SYST:CLOC?` lines one after another and keeps the one with the shortest round trip. The offset is that line's stamp minus the midpoint of its round trip, so it is right to within half the round trip.
  - Both clocks here are the same machine's, so the offset is near 0.
- **Percentiles.** The page keeps the delays of the newest 1000 frames (`DELAYS_KEPT`) since it connected and reports nearest-rank p50 and p95 and the maximum. Because the period runs until it holds them all, the percentiles cover frames of the period alone. The test records how many were drawn before the period (`delayFramesBeforePeriod`). That count is above 0 only if the period reached its 120 s cap first, below about 8.3 fps, and the results then show it rather than the test failing.
- **Clock steps.** The engine stamps with the wall clock, and the page counts on from the offset with its monotonic clock, so a wall-clock step or slew during the period would land whole in every delay.
  - The test measures how far the wall clock moved against the monotonic clock over the period, and fails above 5 ms.
  - A first local run on Docker Desktop (WSL2), before this check, read delays of about 700 ms: the host's clock stepped back by about that much during the period.

Measured 2026-11-30 in [CI run 46330927531](https://github.com/Danie1Le/openscope/actions/runs/46330927531) (job [Web display e2e](https://github.com/Danie1Le/openscope/actions/runs/46330927531/job/141560298656)) at commit 9ba95c7e113e55f80b2bd45f6bc12a4870879d6b.
- Runner: GitHub-hosted `ubuntu-24.04` (image ubuntu24 20261122.23.1, Linux X64, 4 CPUs, AMD EPYC 9V45 96-Core Processor).
- Browser: Chromium 159.0.8154.6, headless, Playwright 1.65.1.
- Engine: release build, g++-14.

Copied from the job's summary:

| Setting or result | Value |
|---|---|
| Acquisition read back (`ACQ:SRAT?;POIN?`, then CH1 to CH4 on) | `1E+06;10000;1;1;1;1`: 1 MS/s, a record length of 10000, 4 channels |
| Measurement period | 30.005287586999998 s |
| Wall clock against monotonic clock over the period | -0.2875869999988936 ms |
| Frames drawn in the period | 1801 |
| Average frame rate | 60.02275414884861 fps |
| Frame rate at the end (last second) | 60.00600060005992 fps |
| End-to-end delay, p50 / p95 / max (newest 1000 frames, 0 from before the period) | 1.48193359375 / 5.99267578125 / 14.463623046875 ms |
| Frames the engine answered with an error, in the period | 0 |
| Clock offset (engine minus browser) | 0.0546875 ms |
| Handshake round trip it came from | 0.099853515625 ms |
| Engine `live` events (blocks dropped or samples skipped) | none |

What the table shows:
- With all four channels on at a record length of 10000, headless Chromium drew 60 frames per second.
- For the median frame, its draw calls ended 1.5 ms after the engine stamped the line; for the slowest of the 1000, 14.5 ms after.
- A frame read just after a repaint waits for the next one, up to 16.7 ms at 60 fps, and that wait is part of the delay.
