# OpenScope

[![CI](https://github.com/Danie1Le/openscope/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/Danie1Le/openscope/actions/workflows/ci.yml?query=branch%3Amain)

**[Live demo](https://danie1le.github.io/openscope/)**: the web display running against a simulated engine in your browser, no install.

OpenScope is a software oscilloscope engine in C++20. It samples simulated signals, triggers them into captures, measures the captures, and exposes all of it to scripts over SCPI.

https://github.com/user-attachments/assets/989744d1-c07c-4d35-92da-09005bb9972b

22 seconds: four channels drawn live from the real engine, through the C++20 engine, SCPI over WebSocket, React pipeline, at 60 fps with a 1.48 ms median delay and two 1-hour soaks with nothing dropped. The display was filmed against the release engine built from `main`. The numbers come from CI and are in [docs/benchmarks.md](docs/benchmarks.md). Also as an [MP4 with sound](docs/media/openscope-web.mp4) in the repo.

[Watch the full film](https://danie1le.github.io/openscope/media/openscope-film.mp4) (2 min)

A live [web display](#web-display) draws the channels in a browser, driving the engine with SCPI over WebSocket as [ADR 0001](docs/adr/0001-ui-speaks-scpi-over-websocket.md) describes. Observability is a planned follow-up and not part of v1.

Further reading:

- [`GLOSSARY.md`](GLOSSARY.md): the domain vocabulary
- [`docs/adr/`](docs/adr/): the main design decisions
- [`docs/scpi-reference.md`](docs/scpi-reference.md): the SCPI grammar, error codes and commands

## Download

[Release v0.1.0](https://github.com/Danie1Le/openscope/releases/tag/v0.1.0) has the engine ready built for Linux on x86-64 and arm64, so you can try it without a compiler or vcpkg. It needs glibc 2.38 or later, such as Ubuntu 24.04 or Debian 13. On Windows, run the x86-64 file in WSL.

```sh
curl -LO https://github.com/Danie1Le/openscope/releases/download/v0.1.0/openscope-engine-v0.1.0-linux-x86_64.tar.gz
curl -LO https://github.com/Danie1Le/openscope/releases/download/v0.1.0/SHA256SUMS
sha256sum --check --ignore-missing SHA256SUMS   # must say OK
tar -xzf openscope-engine-v0.1.0-linux-x86_64.tar.gz
openscope-engine-v0.1.0-linux-x86_64/openscope-engine   # 127.0.0.1:5025, Ctrl+C stops it
```

On arm64, write `arm64` in place of `x86_64`. [Running the engine](#running-the-engine) has the options. The engine has no authentication, so keep it on `127.0.0.1`, the default.

## Build and test

Requirements:

- Linux on x86-64 or arm64 (developed on Ubuntu 24.04)
- GCC 14 or Clang 18
- CMake 3.25+ and Ninja
- [vcpkg](https://github.com/microsoft/vcpkg), with `VCPKG_ROOT` pointing at it

Dependencies are declared in `vcpkg.json`, and vcpkg installs them automatically on the first configure.

```sh
cmake --preset debug      # configure
cmake --build --preset debug
ctest --preset debug
```

The presets run four tests at once, which can take up to about 2 GB of memory with `asan`; `ctest --preset asan -j 2` runs fewer.

CMake reads `CXX` only when it creates a build directory, and every preset reuses `build/<preset>`. To pick or switch the compiler, configure with `--fresh`, which discards the cached configuration:

```sh
CXX=clang++-18 cmake --fresh --preset debug
```

The presets are:

- `debug`
- `release`
- `asan`: AddressSanitizer + UndefinedBehaviorSanitizer
- `tsan`: ThreadSanitizer
- `coverage`: always Clang, for llvm-cov

Each one builds into `build/<preset>`, and warnings are errors in every preset. With Clang, the sanitizer and coverage presets need the compiler runtime (`libclang-rt-18-dev` on Ubuntu).

Formatting and lint use the committed `.clang-format` and `.clang-tidy`:

```sh
clang-format-18 --dry-run --Werror $(git ls-files '*.cpp' '*.hpp')
CXX=clang++-18 cmake --fresh --preset debug && run-clang-tidy-18 -clang-tidy-binary clang-tidy-18 -quiet -p build/debug   # no build needed; fails on any finding
```

## Running the engine

`openscope-engine` runs the instrument live and serves SCPI over TCP, and over WebSocket when given `--ws-port`, until Ctrl+C or SIGTERM. At `*RST` the instrument has 4 channels on a 1 MS/s sample clock. The debug, release, asan, tsan and coverage presets build the engine into `build/<preset>/src/`.

https://github.com/user-attachments/assets/98f5f245-e914-4983-b7dc-6d78ca065644

21 seconds: a SCPI session over TCP, a glitch caught by the trigger, measurements, an FFT and the test counts. Every command, reply, waveform and spectrum in it came from the real engine. Also as an [MP4 with sound](docs/media/openscope.mp4) in the repo.

```sh
cmake --preset release                              # configure
cmake --build --preset release                      # builds build/release/src/openscope-engine
build/release/src/openscope-engine                  # 127.0.0.1:5025
build/release/src/openscope-engine --port 0         # a free port, named in the "listening" log line
build/release/src/openscope-engine --ws-port 5026   # also WebSocket on 127.0.0.1:5026, for the web display
```

| Option | Default | Meaning |
|---|---|---|
| `--address <ip>` | `127.0.0.1` | Local IP address to listen on. The instrument has no authentication, and any other address exposes it to the network. Host names are not resolved. |
| `--port <0-65535>` | `5025` | TCP port; `0` picks a free one. |
| `--ws-port <0-65535>` | off | Also serve SCPI over WebSocket on this port, at the same address and with the same idle timeout; `0` picks a free one. |
| `--ws-origin <origin>` | `http://localhost:5173` and `http://127.0.0.1:5173` | An `Origin` the WebSocket server accepts, written as a browser sends it (`http://host:port`, lower case, no path). Repeat it to allow several; the first replaces the default. An upgrade request with any other `Origin`, or none, is refused with 403. Needs `--ws-port`. |
| `--idle-timeout <1-86400>` | `300` | Seconds a client may go without sending a command or getting a reply before it is disconnected. A client waiting on `*OPC?` or `*WAI` is never idle. |
| `--seed <n>` | `0` | Seed of the generators' noise. The same seed and the same commands give the same signals. |
| `-h`, `--help` | | Print the options and exit. |

Logs go to standard error, one JSON object per line, in ASCII: any other character is written as a `\uXXXX` escape. Each line has `time` and `event`, and the events are `listening`, `connect`, `refuse`, `disconnect`, `live`, `error` and `stopping`. There is one `listening` event per server, and its `transport` field says which: `tcp` or `websocket`.

`live` reports what live mode has lost so far. The engine logs it once after each second in which any of these counts changed:

- `dropped_blocks`: processing fell behind (NFR-1 asks for none)
- `skipped_samples`: acquisition fell behind the wall clock
- `discarded_captures`: captures that would have spanned a dropped block

`stopping` carries the same three counts, along with the `signal` that stopped the engine.

An invalid option exits with status 2. A failure to start, such as a port in use, logs an `error` event and exits with status 1.

```console
$ printf '*IDN?\n' | nc -q 1 127.0.0.1 5025
OpenScope,OS-4,000001,0.1.0
```

[`docs/scpi-reference.md`](docs/scpi-reference.md) lists the commands and the connection rules: one Session per connection, 4 KB lines, 64 MiB replies and 8 clients per transport, and how the WebSocket server frames lines and replies and checks the `Origin`.

The engine keeps each reply in memory until the client has read it, one per connection. Together, replies that nobody reads can hold up to 512 MiB per transport (8 clients x 64 MiB), so 1 GiB with `--ws-port`, until the idle timeout closes those connections. Building a reply takes more memory on top.

## Python client

`python/` holds `openscope-client`, a Python 3.12+ package with typed methods for the SCPI commands. It talks to the engine over a raw TCP socket (standard library only) or through PyVISA (the `visa` extra), with the same API either way. After every line it reads the Session's error queue. If the line queued errors, it raises `ScpiError` with the SCPI code and message.

```python
from openscope_client import Measurement, OpenScope

with OpenScope.connect(port=5025) as scope:  # or OpenScope.open_visa("TCPIP0::localhost::5025::SOCKET")
    print(scope.identify())
    scope.generator(1).frequency = 2000
    scope.single()
    scope.wait_complete()  # SINGle;*OPC?: the capture is complete
    waveform = scope.waveform.read()  # float32 block, placed in time with WAV:PRE?
    print(scope.measure(Measurement.FREQUENCY, channel=1))
```

`python/requirements-dev.txt` pins the package's tools and test dependencies. There are two test suites:

- `python/tests/unit` tests the client against a scripted stand-in.
- `python/tests/integration` is the TCP suite. Each test starts the engine named by `OPENSCOPE_ENGINE_PATH` on a free port, drives it over both transports, and checks that it exits cleanly.

CI runs both suites against the release and ASan + UBSan engines (ASan + UBSan without the latency tests), and against the release engine on arm64, and publishes the results as JUnit XML.

```sh
python3 -m venv .venv && .venv/bin/pip install -r python/requirements-dev.txt -e python
cd python && ../.venv/bin/ruff check . && ../.venv/bin/ruff format --check .
OPENSCOPE_ENGINE_PATH=$PWD/../build/release/src/openscope-engine ../.venv/bin/pytest
```

The TCP suite checks every measurement against the Generator's ground truth, within the spec's NFR-5 and NFR-6 tolerances. It also checks the trigger, faults, run control, statistics and the FFT.

`pytest -m latency -s` prints the SCPI latency numbers (NFR-4). The long stability test runs only when asked for, either with `OPENSCOPE_SOAK_SECONDS=3600 pytest --soak -m soak` or through the Soak workflow. See [`docs/benchmarks.md`](docs/benchmarks.md) for both.

## Web display

`web/` holds the live display: a React + TypeScript page that draws every enabled channel as the engine captures it. Following [ADR 0001](docs/adr/0001-ui-speaks-scpi-over-websocket.md), it drives the instrument only with SCPI, sent over the engine's WebSocket transport, and it has its own Session. It needs Node 22 or later.

```sh
build/release/src/openscope-engine --ws-port 5026   # allows the dev server's origin by default
cd web && npm ci && npm run dev                      # http://127.0.0.1:5173
```

The page connects to `ws://127.0.0.1:5026`. To use another engine, add `?engine=ws://host:port` to the page's address or change the Engine field. The page connects on load only to an engine on this machine (`127.0.0.1`, `localhost` or `[::1]`); for any other host it fills in the field and waits for Connect. A page served from any other origin must be allowed with `--ws-origin <origin>`. Each frame is one SCPI line: the engine's clock (`SYST:CLOC?`), the channel states, and each enabled channel's `WAV:PRE?` and `WAV:DATA?` as a float32 block. Each trace is drawn with min/max decimation per pixel column on a 10 x 8 division grid.

While its tab is hidden, the page draws nothing and reads no waveform. It sends one short line (the clock and the channel states) every 30 s, or about once a minute once the browser slows the hidden tab's timers, so an engine with the default `--idle-timeout` of 300 s keeps it connected. With an idle timeout under about 90 s, a hidden tab can be disconnected. If the browser freezes or discards the tab, the short line stops and the connection is lost (for a frozen tab, once the idle timeout passes): press Connect or reload the page.

The overlay shows the frame rate and the end-to-end delay (p50, p95 and max), measured from the engine's clock stamp to the end of the draw calls. A handshake of `SYST:CLOC?` round trips aligns the two clocks, using the one with the shortest round trip. The same numbers are on `window.__openscopeMetrics`.

`npm run e2e` runs the page in headless Chromium against the release engine (`OPENSCOPE_ENGINE_PATH`) and records what it measures; CI runs it as the Web display e2e job. On a GitHub-hosted `ubuntu-24.04` runner, with 4 channels at a record length of 10000 and 1 MS/s, over a measurement period of at least 30 s, it drew 60.02 frames per second, with an end-to-end delay p50 of 1.48 ms and p95 of 5.99 ms ([CI run](https://github.com/Danie1Le/openscope/actions/runs/46330927531), Chromium 159.0.8154.6). [`docs/benchmarks.md`](docs/benchmarks.md#live-web-display-91) has how it is measured and the full numbers.

`npm run typecheck`, `npm run lint`, `npm test` (Vitest) and `npm run build` are what the Web display CI job runs.

## Fuzzing

The `fuzz` preset (always Clang) builds a libFuzzer target. It splits raw bytes into lines and feeds them to the instrument's execute-line entry point under ASan and UBSan. The low bit of a line's first byte sends it to one of two Sessions, so cross-Session paths are fuzzed too.

CI runs the fuzzer for 60 seconds on every pull request that changes the C++ code. To run it longer locally:

```sh
cmake --preset fuzz && cmake --build --preset fuzz
mkdir -p fuzz-corpus
build/fuzz/fuzz/execute_line_fuzzer -max_total_time=600 -max_len=8192 -dict=fuzz/scpi.dict \
  fuzz-corpus fuzz/corpus
```

New inputs go to `fuzz-corpus`, the first directory, and `fuzz/corpus` holds the committed seeds. A crash leaves its input in a `crash-*` file; pass that file to the fuzzer to replay it.

Longer runs are recorded in [`docs/incidents.md`](docs/incidents.md). It also holds short notes on the real bugs found by the sanitizers, the fuzzer, the soak and the other verification tests.

## Coverage

CI fails when line coverage of the trigger, measurement or SCPI parser area is under 85 % (NFR-11). Each area is gated on its own, not on the sum.

The trigger area holds edge detection (`trigger.cpp`), capture assembly (`capture_assembler.cpp`: pre-trigger samples, holdoff, the Auto timeout and where time zero lands) and block assembly (`block_assembler.cpp`: discarding the capture in progress at a settings change or a dropped block). `tools/coverage_gate.py` sets the threshold, the areas and their files. The llvm-cov report is the `llvm-cov-report` artifact of the CI run.

```sh
CXX=clang++-18 cmake --preset coverage && cmake --build --preset coverage && ctest --preset coverage
python3 tools/coverage_gate.py   # needs llvm-cov-18 and llvm-profdata-18; writes build/coverage/coverage-report.txt
```

## Benchmarks

The `benchmark` preset (Release) installs the vcpkg `benchmarks` feature (Google Benchmark) and fetches KissFFT as a reference only. It builds:

- `fft_benchmark`, which times our FFT against KissFFT from 4K to 1M points. KissFFT is compiled with the same compiler and flags as our code.
- `ring_buffer_benchmark`, which times the SPSC ring buffer between two threads.

CI runs every `*_benchmark` on every pull request that changes the C++ code. It reports the numbers and uploads them as JSON (the `benchmark-results` artifact), without gating on them; a crash fails the step. The same job runs `live_run` for 20 s at 4 channels x 1M points and reports its drop counts the same way. [`docs/benchmarks.md`](docs/benchmarks.md) records measured results.

```sh
CC=gcc-14 CXX=g++-14 cmake --preset benchmark && cmake --build --preset benchmark
build/benchmark/bench/fft_benchmark
build/benchmark/bench/ring_buffer_benchmark
build/benchmark/bench/live_run 60   # live mode at 4 channels x 1 MS/s for 60 s (a sample rate, then a record length, may follow): prints skipped samples, drop counts and *IDN? latency
```

## CI

A pull request into `main` runs the jobs that its changed files need. A push to `main` and a pull request into any other branch run all of them. The jobs are the format check (clang-format and ruff), GCC debug and release, clang-tidy on the Clang debug configuration, ASan + UBSan, TSan, the coverage gate, the 60-second fuzz smoke run, the benchmarks, the Web display job, which type-checks, lints, unit-tests and builds `web/`, and the Web display e2e job, which measures the display against the release engine. GCC release and ASan + UBSan also run the pytest suite, and GCC release and TSan also run natively on arm64 (GitHub's `ubuntu-24.04-arm` runner).

The map from files to jobs is `MAP` in [`.github/scripts/ci_jobs.py`](.github/scripts/ci_jobs.py). A file that is not in it, or any change under `.github/`, runs every job. A test or script that starts to read another area's files needs an entry there.

The `ci-gate` job is the one check meant to be required on `main`. It fails when any job failed or was cancelled, or was skipped although the map runs it. The benchmarks are only reported and never block a merge.

The **Release build** workflow is started by hand. It builds the engine for x86-64 and arm64 with GCC's libraries linked in, packs it with [`packaging/package.sh`](packaging/package.sh), and tests the packed engine in clean Ubuntu 24.04 and Debian 13 containers and with the pytest suite. The archives and their `SHA256SUMS` are in the run's `release-files` artifact. It only builds: tagging and publishing a release is done by hand.

## License

MIT. See [`LICENSE`](LICENSE).
