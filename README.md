# StackScope
### C0 Bytecode Virtual Machine & Live In-Browser Trace Debugger

[![CI](https://github.com/DhruvKithany/StackScope/actions/workflows/ci.yml/badge.svg)](https://github.com/DhruvKithany/StackScope/actions/workflows/ci.yml)
[![Live Demo](https://img.shields.io/badge/Live%20Visualizer-GitHub%20Pages-1d4ed8)](https://dhruvkithany.github.io/StackScope/)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

A stack-based bytecode virtual machine, disassembler, Python `.c0 → .bc0` compiler, and interactive trace debugger implementing the C0 bytecode specification. The native runtime is compiled as portable **C11** (`-std=c11`, `-Wpedantic -Wshadow -Werror` clean; `switch` dispatch default, optional `-DUSE_COMPUTED_GOTO` direct-threaded dispatch). The companion web app runs a **separate live JavaScript bytecode compiler and interpreter** (`visualizer/vm.js`) — **not** WebAssembly and **not** native C pointers.

**Live Visualizer:** [https://dhruvkithany.github.io/StackScope/](https://dhruvkithany.github.io/StackScope/)

![StackScope live C0 bytecode trace debugger showing source-synced PC highlighting, disassembly, nested call frames, operand stack, and trace metrics](docs/screenshots/desktop_recursion_1440x900.png)

---

## Quickstart

Requirements: **GCC (C11)** and **Python 3**. On Windows, use **MinGW-W64 GCC** with `build.bat` (or `python run_all_tests.py`).

### Linux / macOS
```bash
make release
python3 c0c.py examples/factorial.c0 -o factorial.bc0
./c0vm factorial.bc0
./c0vm -d factorial.bc0
./c0vm -t trace.json factorial.bc0
make test
```

### Windows (MinGW GCC)
```bat
build.bat
python c0c.py examples\factorial.c0 -o factorial.bc0
c0vm.exe factorial.bc0
c0vm.exe -d factorial.bc0
c0vm.exe -t trace.json factorial.bc0
build.bat test
```

### Coverage (`gcov`)
```bash
gcc -std=c11 -O0 -g --coverage -Iinclude \
  src/c0vm_main.c src/bc0_reader.c src/c0vm.c src/c0_native.c src/c0vm_disasm.c \
  -o c0vm
python3 run_all_tests.py
gcov -n c0vm-c0vm_main.gcda c0vm-bc0_reader.gcda c0vm-c0vm.gcda c0vm-c0_native.gcda c0vm-c0vm_disasm.gcda
```
Reported on `a5d3e84`: **90.5% `src/c0vm.c` / 72.8% whole project** on the 48 tests; **97.1% / 83.5%** including `tests/test_trace_correctness.py` and the 17 targeted bounds/cleanup regression checks.

---

## Verified Engineering Metrics

| Dimension | Measured Metric | Architectural Context |
|---|---|---|
| **Native Throughput (`-O2` switch, Run A)** | **525.3 MIPS** | 15,000,011 ops in **28.55 ms** (median of 15 runs, i7-12700H, MinGW GCC `-O2`) |
| **Optimization Speedup (`-O0 → -O2`, Run B)** | **3.58× speedup** (`+258%` throughput) | **103.74 ms** (`144.6 MIPS`, `-O0`) → **28.96 ms** (`518.0 MIPS`, `-O2`), **72.1% less time** |
| **Dispatch Comparison (`-O2`, Run C)** | **26.94 ms** (556.8 MIPS, switch) vs **35.40 ms** (423.7 MIPS, goto) | `tests/benchmark_dispatch.py`, 1M ALU loop, median of 15 runs (switch **+31.4% higher throughput**) |
| **In-Browser JS VM** | Measured live per device (~30–60 MIPS typical) | Separate JavaScript interpreter (`visualizer/vm.js`), **not** WebAssembly or native C11 |
| **Executable Footprint** | **102,635 B (100.2 KiB)** (`-O2` switch) | MinGW GCC `13.2.0`, `-std=c11 -Wall -Wextra -Wpedantic -Wshadow -Werror` (`a5d3e84`) |
| **Instruction Set** | **55 defined opcodes** (53 active + 2 no-op tag stubs) | Defined in `include/c0vm.h`, handled in `src/c0vm.c` (`CHECKTAG`, `HASTAG` skip 2 operand bytes) |
| **Frame Memory Overhead** | **56 bytes** per activation record | `40 B` payload + `16 B` padding (includes `uint16_t code_len`; excludes heap `V`/`S` buffers) |
| **Value Representation** | **16 bytes** tagged union | `sizeof(c0_value)` (`c0_val_kind` + 4 B pad + 8 B payload union) |
| **Array Header** | **16 bytes** | `sizeof(c0_array)` (`int32_t count`, `int32_t elt_size`, `void *data`) |
| **Automated Tests** | **48/48 passed** + **17/17 targeted checks** | Plus `test_trace_correctness.py` `PASS` and `diff_test.py` `36/36` corpus (Comparison A skipped w/o `cc0`) |
| **Line Coverage (`gcov`)** | **90.5% `src/c0vm.c` / 72.8% whole** (48 tests); **97.1% / 83.5%** incl. trace & regressions | `a5d3e84`: `522/577` & `828/1,138` (48 tests); `560/577` & `950/1,138` (+ trace & 17 checks; `bc0_reader.c` `100%`) |
| **Runtime Fault Traps** | **12 trap classes** (21 trap tests) | `setjmp` installed prior to `.bc0` parsing; `c0vm_cleanup()` frees frames/heap/trace on unwind |
| **Trace Capacity** | **10,000 steps** (`MAX_TRACE_STEPS`) | Capped deterministically; `collatz(27)` has 2,766 steps (cycles `0..2765`) |

---

## Architecture & Module Inventory

See [`docs/architecture.md`](docs/architecture.md) for deep-dive design notes and [`CHANGES.md`](CHANGES.md) for historical trace/runtime fixes.

```text
┌────────────────────────────────────────────────────────────────────────┐
│                        C0VM SYSTEM ARCHITECTURE                        │
├───────────────────┬────────────────────────────────────────────────────┤
│  .bc0 Object File │  Header (0xC0C0FFEE) · Integer Constant Pool       │
│  (Binary Format)  │  String Literal Pool · Function Pool · Native Pool │
└─────────┬─────────┴────────────────────────────────────────────────────┘
          │ Parsed via src/bc0_reader.c (under setjmp envelope)
          ▼
┌────────────────────────────────────────────────────────────────────────┐
│             FETCH-DECODE-EXECUTE DISPATCH LOOP (src/c0vm.c)            │
│   Dual-mode: portable C11 switch (default) | -DUSE_COMPUTED_GOTO       │
│                                                                        │
│   CALL STACK (MAX_CALL_DEPTH = 1024)          EVALUATION STACK (S)     │
│   ┌────────────────────────────────┐         ┌──────────────────────┐  │
│   │ frame (56 bytes)               │         │ c0_value (16 bytes)  │  │
│   │   fn_id, P, pc, code_len       │         │ [C0_INTEGER, i32]    │  │
│   │   V[]  Local variables array   │         │ [C0_POINTER, void*]  │  │
│   │   S[]  Operand stack buffer    │         │ dynamic cap: realloc │  │
│   └────────────────────────────────┘         └──────────────────────┘  │
│                                                                        │
│   DYNAMIC HEAP MANAGER (freed on exit / longjmp via c0vm_cleanup())    │
│   ├── Struct Allocation (NEW)      -> calloc zeroed, field-bounds chk  │
│   └── Typed Array Heap (NEWARRAY)  -> c0_array { count, elt_size, * }  │
│                                       bounds-checked 0 <= i < count    │
│   Trace exporter emits deterministic symbolic IDs (heap#1, heap#1[0])  │
└─────────┬──────────────────────────────────────────────────────────────┘
          │ INVOKENATIVE (26-slot table dispatch)
          ▼
┌────────────────────────────────────────────────────────────────────────┐
│            NATIVE STANDARD LIBRARY TABLE (src/c0_native.c)             │
│   26 slots: conio (I/O) · string · parse · util/error · args · flush   │
│   c0_string_to_chararray returns tracked c0_array via c0_alloc_array   │
└────────────────────────────────────────────────────────────────────────┘
```

### Module Inventory

| File | Subsystem | Language | Non-blank Lines | Bytes | Role & Invariants |
|---|---|---|---:|---:|---|
| [`src/c0vm.c`](src/c0vm.c) | Core Runtime | C11 | 887 | 34,459 | Dual-mode dispatch loop, bounds checks (`fetch_u8`/`u16`, `VLOAD`/`VSTORE`, `GETFIELD`/`PUTFIELD`), wrapping `uint32_t` arith, unwind cleanup, symbolic heap tracker, JSON trace exporter |
| [`src/c0_native.c`](src/c0_native.c) | Standard Library | C11 | 335 | 11,906 | 26-slot native dispatch table (`c0_string_to_chararray` uses `c0_alloc_array`), stdout capture/free hooks |
| [`src/c0vm_disasm.c`](src/c0vm_disasm.c) | Disassembler | C11 | 269 | 9,068 | Two's-complement offset resolution and bytecode disassembly printer |
| [`src/bc0_reader.c`](src/bc0_reader.c) | Binary Loader | C11 | 155 | 5,311 | Big-endian `.bc0` parser, pool allocator, `bc0_reader_cleanup()` |
| [`src/c0vm_main.c`](src/c0vm_main.c) | CLI Entry Point | C11 | 82 | 2,959 | Flag parser (`-d`, `-t`), `setjmp` installed prior to file loading, cleanup on exit/abort |
| [`include/c0vm.h`](include/c0vm.h) | VM Specifications | C11 | 210 | 9,126 | Core structs (`c0_value`, `frame` w/ `code_len`, `c0_array`, `bc0_file`), 55 opcode definitions, public API |
| [`include/c0_native.h`](include/c0_native.h) | Native Interface | C11 | 69 | 2,735 | Native function prototypes and stdout capture/free hooks |
| [`include/c0vm_abort.h`](include/c0vm_abort.h) | Fault Interceptor | C11 | 43 | 2,114 | Pure ISO C11 variadic `c0_abort`/`c0_assert` and check macros (`-Wpedantic` clean) |
| [`c0c.py`](c0c.py) | Compiler Frontend | Python 3 | 688 | 28,011 | Lexer, recursive-descent parser, `.bc0` binary emitter (`Compiler2`) |
| [`run_all_tests.py`](run_all_tests.py) | Test Harness | Python 3 | 203 | 8,737 | Automated test runner (48 checks) |
| [`tests/generate_tests.py`](tests/generate_tests.py) | Bytecode Suite | Python 3 | 470 | 16,495 | Binary test generator for core `.bc0` unit tests |
| [`tests/diff_test.py`](tests/diff_test.py) | Diff Harness | Python 3 | 157 | 7,566 | Corpus compiler check (`36/36`) + Comparison A vs CMU `cc0` (when installed) |
| [`visualizer/index.html`](visualizer/index.html) | Debugger UI | HTML/CSS/JS | — | 155,968 | Flat light instrument UI, source-synced PC, dynamic legends, trace import, live JS benchmark |
| [`visualizer/vm.js`](visualizer/vm.js) | Browser C0VM & Compiler | JS | 2,109 | 76,898 | Zero-dependency `.bc0` parser, 55-opcode disassembler, C0-subset compiler, live JS VM |
| [`visualizer/programs.js`](visualizer/programs.js) | Built-in Programs | JS | — | 6,778 | 5 base64 `.bc0` demos, editable input specs, `pc → line` source maps, snippets |
| [`visualizer/demos.js`](visualizer/demos.js) | Bundled Traces | JS | — | 771,334 | Generated offline copy of `visualizer/traces/*.json` (committed so GitHub Pages deploys `./visualizer` with no build step) |

---

## Native C11 Microbenchmarks (Offline Reference)

All native benchmarks were recorded **offline** on an Intel Core i7-12700H (2.30 GHz), 64-bit Windows 11, MinGW GCC (`-std=c11`), median of 15 runs per workload. Three separate recorded runs are kept distinct below — do not mix metrics across runs:

### Run A — Baseline `-O2` Switch Workloads

| Workload | Bytecode Ops | Median Wall Time | Derived Rate | Notes |
|---|---|---|---|---|
| **Arithmetic Loop (1M iters)** | 15,000,011 | **28.55 ms** | **525.3 MIPS** | Steady-state compute loop |
| Iterative Fibonacci (N=20) | 10,000 | 6.26 ms | 1.60 MIPS | Process startup bounded (~5 ms floor) |
| Collatz Table (N=1..20) | 5,578 | 5.46 ms | 1.02 MIPS | Process startup bounded (~5 ms floor) |
| Prime Sieve (≤ 50) | 3,223 | 5.16 ms | 624.6 KIPS | Process startup bounded (~5 ms floor) |
| Recursive Factorial (12!) | 1,134 | 5.99 ms | 189.3 KIPS | Process startup bounded (~5 ms floor) |

*Small-workload note*: Because the harness spawns a fresh process per iteration, wall times under ~6.5 ms are dominated by Windows process-launch overhead; only the 1M-iteration loop (15,000,011 ops) measures steady-state interpreter throughput.

### Run B — Optimization Speedup: `-O0` vs `-O2` (Switch Dispatch)

| Workload | `-O0` Baseline | `-O2` Optimized | Speedup | Runtime Reduction | Throughput Gain |
|---|---|---|---|---|---|
| **Arithmetic Loop (15M ops)** | **103.74 ms** (144.6 MIPS) | **28.96 ms** (518.0 MIPS) | **3.58×** | **72.1% less time** | **+258% ops/sec** |
| Iterative Fibonacci (N=20) | 6.57 ms | 6.26 ms | 1.05× | 4.7% | Startup bounded |
| Prime Sieve (≤ 50) | 5.26 ms | 5.16 ms | 1.02× | 1.9% | Startup bounded |
| Recursive Factorial (12!) | 5.35 ms | 5.99 ms | ~1.0× | — | Startup bounded |
| Collatz Table (N=1..20) | 5.23 ms | 5.46 ms | ~1.0× | — | Startup bounded |

### Run C — Dispatch Architecture: Switch vs Computed-Goto (`-O2`)

Dual-mode dispatch is implemented in `src/c0vm.c` and toggled via `-DUSE_COMPUTED_GOTO` (default: portable C11 `switch`). Output from `tests/benchmark_dispatch.py`:

| Workload | Switch (`-O2`) | Computed-Goto (`-O2`) | Switch Rate | Goto Rate | Throughput Delta |
|---|---|---|---|---|---|
| **Arithmetic Loop (1M iters)** | **26.94 ms** | 35.40 ms | **556.8 MIPS** | 423.7 MIPS | Switch **+31.4% higher** (23.9% less time) |
| Collatz Table (N=1..20) | 5.02 ms | **4.80 ms** | 1.11 MIPS | **1.16 MIPS** | Startup bounded |
| Prime Sieve (≤ 50) | 4.94 ms | **4.77 ms** | 652.4 KIPS | **675.7 KIPS** | Startup bounded |
| Recursive Factorial (12!) | 5.20 ms | **5.09 ms** | 218.1 KIPS | **222.8 KIPS** | Startup bounded |
| Iterative Fibonacci (N=20) | 5.84 ms | 5.84 ms | 1.71 MIPS | 1.71 MIPS | Identical (1.00×) |

*Takeaway*: On x86-64 with deep branch predictors, a compact L1-resident `switch` jump table outperformed computed-goto on the tight, low-diversity 1M ALU loop (`556.8` vs `423.7` MIPS). Wall times for the smaller workloads sit at the ~4.8–5.8 ms process-startup floor.

---

## 55-Opcode Instruction Set (`include/c0vm.h`)

All **55** opcodes defined in `include/c0vm.h` and handled in `src/c0vm.c` (**53 active + 2 no-op tag stubs**):

1. **Constant Loading (4):** `0x01 ACONST_NULL`, `0x10 BIPUSH <b>`, `0x13 ILDC <c1> <c2>`, `0x14 ALDC <c1> <c2>`
2. **Local Variables (2):** `0x15 VLOAD <i>`, `0x36 VSTORE <i>` (runtime bounds-checked against `frame.num_vars`)
3. **Stack Manipulation (5):** `0x00 NOP`, `0x57 POP`, `0x58 POP2`, `0x59 DUP`, `0x5F SWAP`
4. **32-bit Arithmetic (6):** `0x60 IADD`, `0x64 ISUB`, `0x68 IMUL`, `0x74 INEG` (defined two's-complement wrapping via `uint32_t`); `0x6C IDIV`, `0x70 IREM` (trap on `y == 0` or `INT32_MIN / -1` and `% -1`)
5. **Bitwise & Shift (6):** `0x78 ISHL`, `0x7A ISHR`, `0x7C IUSHR` (**trap** via `c0_check_shift` if `y < 0` or `y >= 32` — no masking); `0x7E IAND`, `0x80 IOR`, `0x82 IXOR`
6. **Control Flow & Comparisons (15):** `0x99–0x9E IF{EQ,NE,LT,GE,GT,LE}`, `0x9F–0xA4 IF_ICMP{EQ,NE,LT,GE,GT,LE}`, `0xA5 ACMPEQ`, `0xA6 ACMPNE`, `0xA7 GOTO` (relative to instruction start)
7. **Direct Memory Dereference (4):** `0x2E IMLOAD`, `0x4F IMSTORE`, `0x2F AMLOAD`, `0x50 AMSTORE`
8. **Dynamic Heap, Structs & Arrays (7):** `0xBB NEW <s>`, `0xBC NEWARRAY <s>`, `0xBE ARRAYLENGTH`, `0xB4 GETFIELD <o1> <o2>`, `0xB5 PUTFIELD <o1> <o2>` (tracked `HEAP_STRUCT` + `off + 16 <= size` check), `0x62 AADDF <f>`, `0x63 AADDS` (`0 <= i < count` check)
9. **Calls, Returns & Tag Stubs (6):** `0xB8 INVOKESTATIC`, `0xB7 INVOKENATIVE`, `0xB0 RETURN`, `0xBF ATHROW`, `0xC0 CHECKTAG <b1> <b2>` (**no-op stub**), `0xC1 HASTAG <b1> <b2>` (**no-op stub**)

---

## Interactive Live Debugger & Visualizer

The standalone web app ([`visualizer/index.html`](visualizer/index.html), hosted at [https://dhruvkithany.github.io/StackScope/](https://dhruvkithany.github.io/StackScope/)) executes C0 bytecode **live in JavaScript** via [`visualizer/vm.js`](visualizer/vm.js) — **not** WebAssembly and **not** native C11 pointers.

- **Flat light instrument layout**: `#f2f4f7` canvas, hairline-ruled white panels (`#ffffff`), cobalt execution accent (`#1d4ed8`), bold mono wordmark, two type voices (sans UI labels, mono code/data) and two font sizes (`12px` / `15px`), collapsed two-row header + transport chrome. Zero external CDN dependencies.
- **Frame-depth timeline & dynamic legends**: Compact full-width canvas histogram with cycle ruler, event tick lane, drag scrubbing, hover tooltip, and legends filtered strictly to event kinds and opcode classes present in the active trace/function.
- **Source-synced PC, physical stack plates & nested call brackets**: Numbered C0 `Source` pane synced to `(fn_id, pc)` beside `Disassembly`, nested call brackets filling height, bottom-aligned operand stack plates sized to depth, collapsible empty `Heap`/`Stdout` strips, untruncated `Watch` values, and live trace metrics.
- **Live compilation & debugging**: Editable inputs with `Recompile` and visible clamp warnings, line-numbered `Edit C0` editor with compile-error gutter highlight and explicit subset native signatures (`Compile & Load` / `Cancel`), clickable breakpoints, `Over` / `Into` / `Out`, `Replay` at the final cycle, `state before instruction` labels, shareable URL state (`#src=` / `?mode=trace`), and trace JSON import with sample download, schema, validation errors, and raw-pointer normalization.
- **Median-first honest benchmarks**: Live in-browser JS benchmark (reports median ms, median MIPS, min–max range on the visitor's browser) separated clearly from the offline native C11 i7-12700H reference runs above.

*(Additional current captures in [`docs/screenshots/`](docs/screenshots/): `desktop_initial_1440x900.png`, `desktop_recursion_1440x900.png`, `desktop_array_heap_1440x900.png`, and `mobile_390x844.png`.)*

---

## Automated Tests & Coverage

See [`tests/README.md`](tests/README.md) for a script-by-script map of the test suite and coverage reproduction commands.

- **`python3 run_all_tests.py` — `48/48 PASSED`**: 14 bytecode unit tests (`tests/*.bc0`, incl. `opcode_full`), 5 `.c0` compiler tests (`tests/c0/*.c0`), 5 examples (`examples/*.c0`), 21 trap tests (`tests/traps/*.bc0`, 12 trap classes), 1 `stack_grow` dynamic resize test, and 2 CLI tests (`-d`, `-t`).
- **Targeted audit regressions — `17/17 PASSED`**: Verified truncated/empty/partial-function/bad-magic `.bc0` handling under `setjmp`, `c0_string_to_chararray` `c0_array` round-trip + trace `elt_size: 1`, `VLOAD`/`VSTORE`/`fetch_u8`/`fetch_u16`/`GETFIELD`/`PUTFIELD` bounds traps, wrapping `IADD`/`ISUB`/`IMUL`/`INEG`, and trace file closure on abort.
- **`python3 tests/test_trace_correctness.py` — `PASS`**: Validates frame discipline, `locals` count == `num_vars`, symbolic-only heap IDs, and snapshot immutability across all 5 demo traces.
- **`python3 tests/diff_test.py` — `36/36` corpus (`Compiler2 → c0vm`)**: Comparison A against CMU reference `cc0` is implemented (native and WSL) and skipped cleanly when `cc0` is not installed locally.

| File | 48 tests only (`run_all_tests.py`) | 48 tests + trace + 17 regressions |
|---|---:|---:|
| `src/c0vm.c` | **90.5%** (`522 / 577`) | **97.1%** (`560 / 577`) |
| `src/bc0_reader.c` | **87.2%** (`82 / 94`) | **100.0%** (`94 / 94`) |
| `src/c0vm_main.c` | **72.3%** (`34 / 47`) | **76.6%** (`36 / 47`) |
| `include/c0vm.h` | **83.3%** (`10 / 12`) | **100.0%** (`12 / 12`) |
| `src/c0_native.c` | **24.5%** (`48 / 196`) | **43.9%** (`86 / 196`) |
| `src/c0vm_disasm.c` | **62.3%** (`132 / 212`) | **76.4%** (`162 / 212`) |
| **Whole project** | **72.8%** (`828 / 1,138`) | **83.5%** (`950 / 1,138`) |

---

## Limitations

- **No garbage collector**: `c0vm_cleanup()` frees active frames, tracked `NEW`/`NEWARRAY`/`c0_string_to_chararray` blocks, tracker nodes, trace `FILE *`, and the stdout buffer on exit/`longjmp`, while ephemeral native `malloc` strings (`string_join`, `string_sub`, etc.) remain unmanaged.
- **Tag stubs are no-ops**: `CHECKTAG (0xC0)` and `HASTAG (0xC1)` skip 2 operand bytes without runtime tag validation.
- **Two separate VMs**: Browser execution runs JavaScript (`visualizer/vm.js`), not native C11 or WebAssembly; native `525.3–556.8 MIPS` measurements apply only to offline `c0vm`.
- **Small-workload startup floor**: Benchmarks under ~6.5 ms in `tests/benchmark_dispatch.py` are dominated by fresh-process launch overhead on Windows.
- **`build.bat` / `Makefile` sanitizers**: `make sanitize` enables `-fsanitize=address,undefined` on platforms with `libasan` (Linux/macOS); local MinGW-W64 GCC `13.2.0` on Windows does not ship `-lasan`, so default builds stay portable.

---

## Technical References & License

- [The C0 Language Reference Manual](https://c0.cs.cmu.edu/docs/c0-reference.pdf)
- [The Java Virtual Machine Specification (Java SE 8 Edition)](https://docs.oracle.com/javase/specs/jvms/se8/html/jvms-6.html)
- Released under the [MIT License](LICENSE) © 2026 Dhruv Kithany.
