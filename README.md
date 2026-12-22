# StackScope
### C0 Bytecode Virtual Machine & Live In-Browser Debugger

[![CI](https://github.com/DhruvKithany/StackScope/actions/workflows/ci.yml/badge.svg)](https://github.com/DhruvKithany/StackScope/actions/workflows/ci.yml)
[![Live Demo](https://img.shields.io/badge/Live%20Visualizer-GitHub%20Pages-1d4ed8)](https://dhruvkithany.github.io/StackScope/)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

A stack-based bytecode virtual machine, disassembler, Python `.c0 → .bc0` compiler, and interactive trace debugger implementing the C0 bytecode specification. The native runtime is compiled as portable **C11** (`-std=c11`, switch dispatch default, optional `-DUSE_COMPUTED_GOTO` direct-threaded dispatch). The web app runs a **separate live JavaScript bytecode compiler and interpreter** (`visualizer/vm.js`) — **not** WebAssembly and **not** native C pointers.

---

## Verified Engineering Metrics

| Dimension | Measured Metric | Architectural Context |
|---|---|---|
| **Native Throughput (`-O2` switch, Run A)** | **525.3 MIPS** | 15,000,011 instructions in **28.55 ms** (median of 15 runs, i7-12700H, MinGW GCC `-O2`) |
| **Optimization Speedup (`-O0 → -O2`, Run B)** | **3.58× speedup** (`+258%` throughput) | **103.74 ms** (`144.6 MIPS`, `-O0`) → **28.96 ms** (`518.0 MIPS`, `-O2`), **72.1% runtime reduction** |
| **Dispatch Comparison (`-O2`, Run C)** | **26.94 ms** (556.8 MIPS, switch) vs **35.40 ms** (423.7 MIPS, computed-goto) | `tests/benchmark_dispatch.py`, 1M ALU loop, median of 15 runs (switch **+31.4% higher throughput**) |
| **In-Browser JS VM** | Measured live per device (~30–60 MIPS typical) | Runs `visualizer/vm.js` fast loop in the visitor's browser tab (separate from native C11) |
| **Executable Footprint** | **96.3 KB** (`-O2` switch) / **99.8 KB** (`-O2` goto) | 98,595 B / 102,214 B standalone Windows binary, zero dynamic deps outside libc (`-O0`: 105,964 B) |
| **Instruction Set Coverage** | **55 defined opcodes** (53 active + 2 no-op tag stubs) | Defined in `include/c0vm.h`, handled in `src/c0vm.c` (`CHECKTAG`, `HASTAG` skip 2 operand bytes) |
| **Frame Memory Overhead** | **56 bytes** per activation record | `sizeof(frame)` on 64-bit host (verified via `gcc -std=c11`) |
| **Value Representation** | **16 bytes** tagged union | `sizeof(c0_value)` (4 B tag + 4 B padding + 8 B payload union) |
| **Array Header** | **16 bytes** | `sizeof(c0_array)` (`int32_t count`, `int32_t elt_size`, `void *data`) |
| **Automated Tests** | **48 / 48 passed (100%)** | 14 bytecode unit tests (incl. `opcode_full`), 5 `.c0` compiler tests, 5 examples, 21 traps, 1 stack resize, 2 CLI tests |
| **Line Coverage (`gcov`)** | **96.4% `src/c0vm.c` core** / **73.6% whole project** | `src/c0vm.c`: 453/470 lines; `src/bc0_reader.c`: 71/79 (89.9%); `src/c0_native.c`: 22.6% |
| **Runtime Fault Traps** | **12 trap classes** (21 test binaries) | Unwound cleanly via `setjmp` / `longjmp` (zero unhandled segfaults) |
| **Trace Capacity** | **10,000 steps** (`MAX_TRACE_STEPS`) | Capped deterministically to keep trace JSON bounded; `collatz(27)` has 2,766 steps (cycles `0..2765`) |

---

## Architectural Breakdown

```text
┌────────────────────────────────────────────────────────────────────────┐
│                        C0VM SYSTEM ARCHITECTURE                        │
├───────────────────┬────────────────────────────────────────────────────┤
│  .bc0 Object File │  Header (0xC0C0FFEE) · Integer Constant Pool       │
│  (Binary Format)  │  String Literal Pool · Function Pool · Native Pool │
└─────────┬─────────┴────────────────────────────────────────────────────┘
          │ Parsed via src/bc0_reader.c
          ▼
┌────────────────────────────────────────────────────────────────────────┐
│             FETCH-DECODE-EXECUTE DISPATCH LOOP (src/c0vm.c)            │
│   Dual-mode: portable C11 switch (default) | -DUSE_COMPUTED_GOTO       │
│                                                                        │
│   CALL STACK (MAX_CALL_DEPTH = 1024)          EVALUATION STACK (S)     │
│   ┌────────────────────────────────┐         ┌──────────────────────┐  │
│   │ frame (56 bytes)               │         │ c0_value (16 bytes)  │  │
│   │   P[]  Bytecode pointer        │         │ [C0_INTEGER, i32]    │  │
│   │   pc   16-bit program counter  │         │ [C0_POINTER, void*]  │  │
│   │   V[]  Local variables array   │         │ dynamic cap: realloc │  │
│   │   S[]  Operand stack buffer    │         └──────────────────────┘  │
│   └────────────────────────────────┘                                   │
│                                                                        │
│   DYNAMIC HEAP MANAGER                                                 │
│   ├── Struct Allocation (NEW)      -> calloc zero-initialized block    │
│   └── Typed Array Heap (NEWARRAY)  -> c0_array { count, elt_size, * }  │
│                                       bounds-checked 0 <= i < count    │
│   Trace exporter emits deterministic symbolic IDs (heap#1, heap#1[0])  │
└─────────┬──────────────────────────────────────────────────────────────┘
          │ INVOKENATIVE (Table Dispatch)
          ▼
┌────────────────────────────────────────────────────────────────────────┐
│            NATIVE STANDARD LIBRARY TABLE (src/c0_native.c)             │
│   26 slots: conio (I/O) · string · parse · util/error · args · flush   │
│   Stdout capture buffer for JSON trace snapshots                       │
└────────────────────────────────────────────────────────────────────────┘
```

### Module Inventory

| File | Subsystem | Language | Lines | Size (Bytes) | Role & Invariants |
|---|---|---|---|---|---|
| [`src/c0vm.c`](src/c0vm.c) | Core Runtime | C11 | 825 | 31,560 | Dual-mode dispatch loop, frame push/pop, symbolic heap tracker, JSON trace exporter |
| [`src/c0_native.c`](src/c0_native.c) | Standard Library | C11 | 327 | 11,650 | 26-slot native dispatch table (`conio`, `string`, `parse`, `util`, `args`, `flush`) |
| [`src/c0vm_disasm.c`](src/c0vm_disasm.c) | Disassembler | C11 | 269 | 9,068 | Two's-complement offset resolution and bytecode disassembly printer |
| [`src/bc0_reader.c`](src/bc0_reader.c) | Binary Loader | C11 | 134 | 4,770 | Big-endian `.bc0` parser, pool allocator, magic validation |
| [`src/c0vm_main.c`](src/c0vm_main.c) | CLI Entry Point | C11 | 77 | 2,690 | Flag parser (`-d`, `-t`), `setjmp` fault envelope, exit codes |
| [`include/c0vm.h`](include/c0vm.h) | VM Specifications | C11 | 203 | 8,703 | Struct layouts, 55 opcode definitions, public API |
| [`include/c0_native.h`](include/c0_native.h) | Native Interface | C11 | 68 | 2,695 | Native function prototypes and stdout capture hooks |
| [`include/c0vm_abort.h`](include/c0vm_abort.h) | Fault Interceptor | C11 | 41 | 1,967 | `setjmp`/`longjmp` runtime abort and check macros |
| [`c0c.py`](c0c.py) | Compiler Frontend | Python 3 | 823 | 34,826 | Lexer, recursive-descent parser, `.bc0` binary emitter |
| [`run_all_tests.py`](run_all_tests.py) | Test Harness | Python 3 | 203 | 8,737 | Automated test runner (48 checks) |
| [`tests/generate_tests.py`](tests/generate_tests.py) | Bytecode Suite | Python 3 | 470 | 16,495 | Binary test generator for core `.bc0` unit tests |
| [`visualizer/index.html`](visualizer/index.html) | Debugger UI | HTML/CSS/JS | — | — | Light instrument UI, frame-depth timeline hero, breakpoints, watch, import schema, live benchmark |
| [`visualizer/vm.js`](visualizer/vm.js) | Browser C0VM & Compiler | JS | — | — | Zero-dependency `.bc0` parser, 55-opcode disassembler, C0-subset compiler, live JS VM |
| [`visualizer/programs.js`](visualizer/programs.js) | Built-in Programs | JS | — | — | Base64 `.bc0` binaries, editable input specs, `pc → line` source maps, C0 source templates & snippets |

---

## Native C11 Microbenchmarks (Offline Reference)

All native benchmarks were recorded **offline** on an Intel Core i7-12700H (2.30 GHz), 64-bit Windows 11, MinGW GCC (`-std=c11`), median of 15 runs per workload. Three separate recorded runs are kept distinct below:

### Run A — Baseline `-O2` Switch Workloads

| Workload | Bytecode Ops | Median Wall Time | Derived Rate | Notes |
|---|---|---|---|---|
| **Arithmetic Loop (1M iters)** | 15,000,011 | **28.55 ms** | **525.3 MIPS** | Steady-state compute loop |
| Iterative Fibonacci (N=20) | 10,000 | 6.26 ms | 1.60 MIPS | Process startup bounded (~5 ms floor) |
| Collatz Table (N=1..20) | 5,578 | 5.46 ms | 1.02 MIPS | Process startup bounded (~5 ms floor) |
| Prime Sieve (≤ 50) | 3,223 | 5.16 ms | 624.6 KIPS | Process startup bounded (~5 ms floor) |
| Recursive Factorial (12!) | 1,134 | 5.99 ms | 189.3 KIPS | Process startup bounded (~5 ms floor) |

*Small-workload note*: Because `run` invokes a fresh process per iteration, wall times under ~6.5 ms are dominated by Windows process launch overhead; only the 1M-iteration loop (15,000,011 ops) measures steady-state interpreter throughput.

*(In the web debugger, `collatz(27)` is preloaded as an isolated single sequence of **2,766 steps (cycles `0..2765`)** for interactive inspection.)*

### Run B — Optimization Speedup: `-O0` vs `-O2` (Switch Dispatch)

| Workload | `-O0` Baseline | `-O2` Optimized | Speedup | Runtime Reduction | Throughput Gain |
|---|---|---|---|---|---|
| **Arithmetic Loop (15M ops)** | **103.74 ms** (144.6 MIPS) | **28.96 ms** (518.0 MIPS) | **3.58×** | **72.1% less time** | **+258% ops/sec** |
| Iterative Fibonacci (N=20) | 6.57 ms | 6.26 ms | 1.05× | 4.7% | Startup bounded |
| Prime Sieve (≤ 50) | 5.26 ms | 5.16 ms | 1.02× | 1.9% | Startup bounded |
| Recursive Factorial (12!) | 5.35 ms | 5.99 ms | ~1.0× | — | Startup bounded |
| Collatz Table (N=1..20) | 5.23 ms | 5.46 ms | ~1.0× | — | Startup bounded |

### Run C — Dispatch Architecture: Switch vs Computed-Goto (`-O2`)

Dual-mode dispatch is **implemented** in `src/c0vm.c` and toggled via `-DUSE_COMPUTED_GOTO` (default: portable C11 `switch`). Output from `tests/benchmark_dispatch.py`:

| Workload | Switch (`-O2`) | Computed-Goto (`-O2`) | Switch Rate | Goto Rate | Throughput Delta |
|---|---|---|---|---|---|
| **Arithmetic Loop (1M iters)** | **26.94 ms** | 35.40 ms | **556.8 MIPS** | 423.7 MIPS | Switch **+31.4% higher** (23.9% less time) |
| Collatz Table (N=1..20) | 5.02 ms | **4.80 ms** | 1.11 MIPS | **1.16 MIPS** | Startup bounded |
| Prime Sieve (≤ 50) | 4.94 ms | **4.77 ms** | 652.4 KIPS | **675.7 KIPS** | Startup bounded |
| Recursive Factorial (12!) | 5.20 ms | **5.09 ms** | 218.1 KIPS | **222.8 KIPS** | Startup bounded |
| Iterative Fibonacci (N=20) | 5.84 ms | 5.84 ms | 1.71 MIPS | 1.71 MIPS | Identical (1.00×) |

*Takeaway*: On x86-64 with deep branch predictors, a compact L1-resident `switch` jump table outperformed computed-goto on the tight, low-diversity 1M ALU loop (`556.8` vs `423.7` MIPS). Wall times for the smaller workloads sit at the ~4.8–5.8 ms process startup floor.

---

## 55-Opcode Instruction Set (`include/c0vm.h`)

All **55** opcodes defined in `include/c0vm.h` and handled in `src/c0vm.c` (`53` active + `2` no-op tag stubs):

### 1. Constant Loading (4 opcodes)
- `0x01 ACONST_NULL`: Push `NULL` pointer.
- `0x10 BIPUSH <b>`: Push sign-extended 8-bit integer.
- `0x13 ILDC <c1> <c2>`: Push 32-bit integer from `int_pool[(c1<<8)|c2]`.
- `0x14 ALDC <c1> <c2>`: Push pointer into `string_pool[(c1<<8)|c2]`.

### 2. Local Variables (2 opcodes)
- `0x15 VLOAD <i>`: Push local `V[i]`.
- `0x36 VSTORE <i>`: Pop top value into local `V[i]`.

### 3. Stack Manipulation (5 opcodes)
- `0x00 NOP`: No operation.
- `0x57 POP`: Discard top value.
- `0x58 POP2`: Discard top two values.
- `0x59 DUP`: Duplicate top value.
- `0x5F SWAP`: Exchange top two stack values.

### 4. Signed 32-bit Arithmetic (6 opcodes)
- `0x60 IADD`: `x + y` (wrapping).
- `0x64 ISUB`: `x - y`.
- `0x68 IMUL`: `x * y`.
- `0x6C IDIV`: `x / y` (traps on `y == 0` or `INT32_MIN / -1`).
- `0x70 IREM`: `x % y` (traps on `y == 0` or `INT32_MIN % -1`).
- `0x74 INEG`: `-x`.

### 5. Bitwise & Shift Operations (6 opcodes)
- `0x78 ISHL`: `x << y` (**traps** via `c0_check_shift` if `y < 0` or `y >= 32` — does **not** mask).
- `0x7A ISHR`: Arithmetic right shift `x >> y` (**traps** if `y < 0` or `y >= 32`).
- `0x7C IUSHR`: Logical right shift `(uint32_t)x >> y` (**traps** if `y < 0` or `y >= 32`).
- `0x7E IAND`: Bitwise AND (`x & y`).
- `0x80 IOR`: Bitwise OR (`x | y`).
- `0x82 IXOR`: Bitwise XOR (`x ^ y`).

### 6. Control Flow & Comparisons (15 opcodes)
- `0x99 IFEQ`, `0x9A IFNE`, `0x9B IFLT`, `0x9C IFGE`, `0x9D IFGT`, `0x9E IFLE` (`<o1> <o2>`): Branch relative to instruction start if `v cmp 0`.
- `0x9F IF_ICMPEQ`, `0xA0 IF_ICMPNE`, `0xA1 IF_ICMPLT`, `0xA2 IF_ICMPGE`, `0xA3 IF_ICMPGT`, `0xA4 IF_ICMPLE` (`<o1> <o2>`): Branch if `a cmp b`.
- `0xA5 ACMPEQ`, `0xA6 ACMPNE` (`<o1> <o2>`): Pointer equality/inequality branch.
- `0xA7 GOTO <o1> <o2>`: Unconditional relative jump.

### 7. Direct Memory Dereferencing (4 opcodes)
- `0x2E IMLOAD`: Pop address `p`, push 32-bit int `*p`.
- `0x4F IMSTORE`: Pop int `v`, address `p`; write `*p = v`.
- `0x2F AMLOAD`: Pop address `p`, push pointer `*p`.
- `0x50 AMSTORE`: Pop pointer `v`, address `p`; write `*p = v`.

### 8. Dynamic Heap, Structs & Arrays (7 opcodes)
- `0xBB NEW <s>`: Allocate zero-initialized struct of `s` bytes.
- `0xBC NEWARRAY <s>`: Pop count `n` (traps if `< 0`), allocate array of `s`-byte elements.
- `0xBE ARRAYLENGTH`: Pop array pointer, push element count `n`.
- `0xB4 GETFIELD <o1> <o2>`: Pop struct pointer, push `c0_value` at byte offset `off`.
- `0xB5 PUTFIELD <o1> <o2>`: Pop value and struct pointer, write `c0_value` at byte offset `off`.
- `0x62 AADDF <f>`: Pop pointer, push field address `p + f`.
- `0x63 AADDS`: Pop index `i` and array `a`, bounds-check `0 <= i < count`, push `&a[i]`.

### 9. Function Calls, Returns & Tag Stubs (6 opcodes)
- `0xB8 INVOKESTATIC <c1> <c2>`: Push activation frame, bind args in `V[0..num_args-1]`, call function.
- `0xB7 INVOKENATIVE <c1> <c2>`: Dispatch native C function by table index.
- `0xB0 RETURN`: Pop frame, push return value to caller (exits if depth reaches 0).
- `0xBF ATHROW`: Abort execution with user message.
- `0xC0 CHECKTAG <b1> <b2>`: **No-op stub** (consumes 2 operand bytes, no tag check).
- `0xC1 HASTAG <b1> <b2>`: **No-op stub** (consumes 2 operand bytes, no tag check).

---

## Interactive Live Debugger & Visualizer

The standalone web app ([`visualizer/index.html`](visualizer/index.html), hosted at https://dhruvkithany.github.io/StackScope/) executes C0 bytecode **live in JavaScript** via [`visualizer/vm.js`](visualizer/vm.js) — **not** WebAssembly and **not** native C11 pointers.

- **Flat light instrument layout**: `#f2f4f7` canvas, hairline-ruled white panels (`#ffffff`), cobalt execution accent (`#1d4ed8`), bold mono wordmark, strictly two type voices (sans UI labels, mono code/data) and two font sizes (`12px` / `15px`), collapsed two-row header + transport chrome. Zero external CDN dependencies, zero decorative numerals or hatched/dashed trays.
- **Frame-depth timeline & dynamic legends**: Compact full-width canvas histogram with cycle ruler, event tick lane, drag scrubbing, hover tooltip, and dynamic legends showing only event kinds and opcode classes present in the active trace/function.
- **Source-synced PC, physical stack plates & nested call brackets**: Read-only numbered C0 `Source` pane synced directly to the active `(fn_id, pc)` beside `Disassembly`, nested call brackets filling vertical height, bottom-aligned operand stack plates sized to stack depth, collapsible 32px empty `Heap`/`Stdout` strips, untruncated `Watch` values, and live trace metrics.
- **Live compilation & debugging**: Editable inputs with `Recompile` (patches int8 operand bytes or recompiles C0 source for larger values) and visible clamp warnings, line-numbered `Edit C0` editor with compile-error gutter highlight and explicit subset native signatures (`Compile & Load` / `Cancel`), clickable disassembly/source breakpoints, `Over` / `Into` / `Out`, `Replay` at the final cycle, `state before instruction` labels, resolved native/string labels (`printint`, `println`, `str#0 ("...")`), shareable URL state (including custom C0 `#src=` links and `?mode=trace`), and trace JSON import with sample download, schema, validation errors, and raw-pointer normalization.
- **Median-first honest benchmarks**: Live in-browser JS benchmark (reports median ms, median MIPS, min–max range on the visitor's browser) separated clearly from the offline native C11 i7-12700H reference runs above.

---

## Automated Test Suite (48 / 48 Passing)

```bash
python run_all_tests.py
```

1. **14 Bytecode Unit Tests (`tests/*.bc0`)**: `add`, `array_heap`, `bitwise`, `divide`, `factorial`, `ifelse`, `locals`, `loop`, `modulo`, `multiply`, `negate`, `negative_return`, `opcode_full`, `return42`.
2. **5 C0 Source Compiler Tests (`tests/c0/*.c0`)**: `collatz`, `factorial`, `fibonacci`, `hello`, `primes`.
3. **5 Example Programs (`examples/*.c0`)**: `collatz.c0`, `factorial.c0`, `fibonacci.c0`, `hello.c0`, `primes.c0`.
4. **21 Runtime Fault Trap Tests (`tests/traps/*.bc0`)**: Verifies exit code `1` and exact `stderr` message across all 12 trap classes (div/mod zero, div/mod overflow, shift `<0` / `>=32`, null deref, array bounds, negative alloc, call stack overflow `MAX_CALL_DEPTH=1024`, stack underflow & peek, user abort, pool/aldc/static/empty-fn bounds, native bounds, unknown opcode, `_c0_main` non-zero args).
5. **1 Dynamic Stack Growth Test (`tests/traps/stack_grow.bc0`)**: Exercises operand stack `realloc` growth (`32 → 64`).
6. **2 CLI Instrumentation Tests**: Disassembly (`c0vm -d`) and symbolic JSON trace export (`c0vm -t`).

---

## Technical References

- [The C0 Language Reference Manual](https://c0.cs.cmu.edu/docs/c0-reference.pdf)
- [The Java Virtual Machine Specification (Java SE 8 Edition)](https://docs.oracle.com/javase/specs/jvms/se8/html/jvms-6.html)
