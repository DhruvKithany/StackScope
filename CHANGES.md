# StackScope Fixes & Redesign (`fix/stackscope-polish`)

## Phase 1: Correctness Bugs

### 1.1 Call frame bug on `invokestatic` and `return`
- **Root cause (`src/c0vm.c:241-242`, `736-737`, `769-782`)**: At initialization (`src/c0vm.c:241-242`), `_c0_main` was already placed at `call_stack[0]` with `call_depth = 1`. In `OP_CASE(INVOKESTATIC)` (`src/c0vm.c:736-737`), `call_stack[call_depth++] = fr; fr = make_frame(...);` pushed the *caller* frame a second time into `call_stack` instead of pushing the new callee frame, leaving the active callee `fr` outside `call_stack`. Because the trace emitter (`src/c0vm.c:358-371`) iterates `call_stack[0..call_depth-1]`, every trace step after `invokestatic` emitted duplicate caller frames (`_c0_main`, `_c0_main`) and omitted the callee frame. `OP_CASE(RETURN)` (`src/c0vm.c:781`) then indexed `call_stack[call_depth]` rather than `call_stack[call_depth - 1]`.
- **Fix**: `OP_CASE(INVOKESTATIC)` now assigns `fr = make_frame(fidx, callee, args); call_stack[call_depth++] = fr;`, and `OP_CASE(RETURN)` restores `fr = call_stack[call_depth - 1]`. Caller frames remain frozen at their return address (`pc` after `fetch_u16`), callee frames start at `pc = 0` with popped arguments in `V[0..num_args-1]`, and recursion produces N distinct frames.
- **Traces**: Rebuilt `c0vm.exe` and regenerated all 5 traces in `visualizer/traces/*.json` and `visualizer/demos.js`.

### 1.2 Locals count mismatch
- **Root cause (`src/c0vm.c:87-91`)**: `make_frame` computed `uint16_t nv = f->num_vars > 0 ? f->num_vars : 1;` and set `fr->num_vars = nv;`, allocating and tracing `V[0] INT 0` even when `f->num_vars == 0` (such as `_c0_main` in `factorial.bc0`).
- **Fix**: `make_frame` now sets `fr->num_vars = f->num_vars;` (while still allocating at least 1 `c0_value` slot internally so `fr->V` is non-null). Additionally, `visualizer/index.html` previously parsed `vstore V[1]` with `step.mnemonic.split(' ')[1]` (`parseInt("V[1]", 10) -> NaN`), so local change highlighting never triggered; it now diffs `frame.locals` against the previous rendered step.

### 1.3 Execution log timing convention
- **Convention chosen**: **Pre-execution ("about to execute")**. `src/c0vm.c:332` emits each trace step *before* executing the instruction at `(step.fn_id, step.pc)`. All UI elements now follow this single convention:
  - State panels show the VM state *before* executing the highlighted instruction.
  - The unified instruction card describes what the highlighted instruction *will do* in future tense (`"Will freeze caller PC at return address 0x0005, push activation frame for fn_1(arg0) (call depth 1 -> 2), and jump to 0x0000."`).
  - Depth numbers in the description match `step.call_stack.length -> step.call_stack.length + 1` (or `- 1` on `return`).

## Phase 2: Layout Fixes (`visualizer/index.html`)
- **Operand stack clipping**: Replaced `flex-direction: column-reverse` with normal top-to-bottom stack order (top of stack first) inside `overflow-y: auto; min-height: 0`, anchored to the bottom via `margin-top: auto` on the first child and `operandStack.scrollTop = 0` on update so the top of stack is always visible.
- **Resizable call stack**: Added a pointer-captured horizontal splitter (`#stackSplitter`) between the operand stack and call stack panels, clamped between `80px` and `70%` of `.center-split`, double-click to reset (`280px`), persisted in `localStorage` (`stackscope.callPanelHeight`), and keyboard-accessible (`ArrowUp`/`ArrowDown`/`Home`).
- **Disassembly horizontal scroll**: Added `min-width: 0` on grid/flex children, `overflow-x: hidden` on `#bytecodeListing`, fixed-width address/gutter columns, and ellipsis truncation on long mnemonics. Active instructions scroll into view vertically via `scrollIntoView({ block: 'nearest' })`.
- **Dead space & collapsible panels**: `#heapPanel` collapses to a slim bar when empty and expands when heap blocks exist; `#stdoutPanel` is collapsible via a header toggle button and auto-expands when stdout is non-empty.

## Phase 3: Redesign (`visualizer/index.html`)
- **Typography & tokens**: Removed external Google Fonts CDN dependency in favor of a self-contained monospace/sans stack (`--font-mono`, `--font-sans`) with `14px` base mono size and CSS custom properties for surface elevations (`--surface-bg`, `--surface-panel`, `--surface-raised`), text hierarchy, single execution accent (`--accent: #58a6ff`), semantic type tags (`int`, `bool`, `char`, `string`, `ptr`, `array`, `struct`), and desaturated change highlights (`--change-add`, `--change-remove`).
- **Unified instruction card**: Merged the redundant mechanics strip and execution log banner into a single `aria-live="polite"` card showing mnemonic, stack effect, and future-tense explanation.
- **Timeline scrubber**: Replaced `<input type="range">` with an interactive timeline track (`#timelineTrack`) featuring call/return/alloc event markers, hover tooltip (`cycle N · mnemonic`), click-to-jump, drag-to-scrub, prominent `cycle X / Y` readout, and SVG icon+label transport buttons.
- **Animations & accessibility**: Added directional <= 220ms push/change animations (respecting `prefers-reduced-motion`), visible `:focus-visible` rings, ARIA roles/labels, and responsive vertical stacking below `1000px`.
- **Architecture Spec modal**: Updated the Memory Hierarchy and Formal Semantics tabs to match the fixed frame/PC/locals behavior and pre-execution snapshot convention.

## Autonomous Decisions
- Chose **pre-execution ("will do")** tense for the instruction card because `src/c0vm.c` captures snapshots before instruction execution.
- Removed the external Google Fonts `<link>` so the visualizer is 100% self-contained and offline-ready.
- Defaulted initial load to cycle `0` (previously `1`) so `Home`/`Reset` and initial load match.

## Verification
- `python run_all_tests.py`: 48/48 passed.
- `python tests/test_trace_correctness.py`: passed (covers `invokestatic`/`return` frames, `num_vars` matching, all 5 built-in demo traces, and snapshot immutability).
- Playwright headless browser verification (`1440x900` and `2560x1440`, screenshots in `docs/screenshots/`): passed with 0 console errors/warnings, 0 horizontal overflow, keyboard round-trip 0 -> 51 -> 0 verified, splitter drag verified without overlap, and custom trace import verified.
