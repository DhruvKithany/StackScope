/*
 * StackScope In-Browser C0 Bytecode Toolchain (vm.js)
 * Zero-dependency vanilla JS implementation:
 *   - BC0Parser        : Big-endian .bc0 binary loader (magic 0xC0C0FFEE)
 *   - C0Disassembler   : 45-opcode disassembler matching src/c0vm_disasm.c
 *   - C0Compiler       : C0-subset -> .bc0 compiler (functions, recursion, loops,
 *                        conditionals, bitwise, strings, natives, int[] arrays)
 *   - C0VM             : Live 45-opcode bytecode interpreter with deterministic
 *                        symbolic heap IDs (heap#N, heap#N[i], str#offset, NULL),
 *                        pre-execution trace snapshots, runtime trap checking,
 *                        and fast non-tracing mode for live browser benchmarks.
 *
 * Exposes window.StackScopeVM (browser) and module.exports (Node parity tests).
 */
(function (root) {
  'use strict';

  const BC0_MAGIC = 0xC0C0FFEE;
  const MAX_CALL_DEPTH = 1024;
  const DEFAULT_MAX_TRACE_STEPS = 10000;

  // Opcode table (matches include/c0vm.h)
  const OP = {
    NOP:          0x00,
    ACONST_NULL:  0x01,
    BIPUSH:       0x10,
    ILDC:         0x13,
    ALDC:         0x14,
    VLOAD:        0x15,
    IMLOAD:       0x2E,
    AMLOAD:       0x2F,
    VSTORE:       0x36,
    IMSTORE:      0x4F,
    AMSTORE:      0x50,
    POP:          0x57,
    POP2:         0x58,
    DUP:          0x59,
    SWAP:         0x5F,
    IADD:         0x60,
    AADDF:        0x62,
    AADDS:        0x63,
    ISUB:         0x64,
    IMUL:         0x68,
    IDIV:         0x6C,
    IREM:         0x70,
    INEG:         0x74,
    ISHL:         0x78,
    ISHR:         0x7A,
    IUSHR:        0x7C,
    IAND:         0x7E,
    IOR:          0x80,
    IXOR:         0x82,
    IFEQ:         0x99,
    IFNE:         0x9A,
    IFLT:         0x9B,
    IFGE:         0x9C,
    IFGT:         0x9D,
    IFLE:         0x9E,
    IF_ICMPEQ:    0x9F,
    IF_ICMPNE:    0xA0,
    IF_ICMPLT:    0xA1,
    IF_ICMPGE:    0xA2,
    IF_ICMPGT:    0xA3,
    IF_ICMPLE:    0xA4,
    ACMPEQ:       0xA5,
    ACMPNE:       0xA6,
    GOTO:         0xA7,
    RETURN:       0xB0,
    GETFIELD:     0xB4,
    PUTFIELD:     0xB5,
    INVOKENATIVE: 0xB7,
    INVOKESTATIC: 0xB8,
    NEW:          0xBB,
    NEWARRAY:     0xBC,
    ARRAYLENGTH:  0xBE,
    ATHROW:       0xBF,
    CHECKTAG:     0xC0,
    HASTAG:       0xC1,
  };

  // Native table metadata (matches c0_native_table[] in src/c0_native.c)
  const NATIVE_SPECS = {
    print:           { fti: 0,  args: 1 },
    println:         { fti: 1,  args: 1 },
    printint:        { fti: 2,  args: 1 },
    printbool:       { fti: 3,  args: 1 },
    printchar:       { fti: 4,  args: 1 },
    readline:        { fti: 5,  args: 0 },
    string_length:   { fti: 6,  args: 1 },
    string_charat:   { fti: 7,  args: 2 },
    string_compare:  { fti: 8,  args: 2 },
    string_equal:    { fti: 9,  args: 2 },
    string_sub:      { fti: 10, args: 3 },
    string_join:     { fti: 11, args: 2 },
    string_fromchar: { fti: 12, args: 1 },
    int_to_string:   { fti: 16, args: 1 },
    string_to_int:   { fti: 17, args: 1 },
    bool_to_string:  { fti: 18, args: 1 },
    char_to_string:  { fti: 19, args: 1 },
    abort:           { fti: 20, args: 1 },
    assert_msg:      { fti: 21, args: 2 },
    error:           { fti: 22, args: 1 },
    args_argc:       { fti: 23, args: 0 },
    flush:           { fti: 25, args: 0 },
  };

  const NATIVE_NAMES_BY_FTI = {};
  Object.keys(NATIVE_SPECS).forEach((name) => {
    NATIVE_NAMES_BY_FTI[NATIVE_SPECS[name].fti] = name;
  });

  function base64ToBytes(b64) {
    if (typeof atob === 'function') {
      const bin = atob(b64);
      const out = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
      return out;
    }
    return new Uint8Array(Buffer.from(b64, 'base64'));
  }

  function bytesToBase64(bytes) {
    if (typeof btoa === 'function') {
      let s = '';
      for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
      return btoa(s);
    }
    return Buffer.from(bytes).toString('base64');
  }

  function decodeUtf8(bytes) {
    if (typeof TextDecoder !== 'undefined') {
      return new TextDecoder('utf-8').decode(bytes);
    }
    return Buffer.from(bytes).toString('utf8');
  }

  function encodeUtf8(str) {
    if (typeof TextEncoder !== 'undefined') {
      return new TextEncoder().encode(str);
    }
    return new Uint8Array(Buffer.from(str, 'utf8'));
  }

  function readCString(poolBytes, offset) {
    if (offset < 0 || offset >= poolBytes.length) {
      throw new Error(`string pool offset ${offset} out of range (len=${poolBytes.length})`);
    }
    let end = offset;
    while (end < poolBytes.length && poolBytes[end] !== 0) end++;
    return decodeUtf8(poolBytes.subarray(offset, end));
  }

  function toSigned8(v) {
    return (v << 24) >> 24;
  }

  function toSigned16(v) {
    return (v << 16) >> 16;
  }

  // -------------------------------------------------------------------------
  // BC0Parser
  // -------------------------------------------------------------------------
  function parseBC0(inputBytes) {
    const bytes = inputBytes instanceof Uint8Array ? inputBytes : new Uint8Array(inputBytes);
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    let pos = 0;

    function need(n) {
      if (pos + n > bytes.length) {
        throw new Error(`Truncated .bc0 buffer at byte ${pos} (needed ${n} bytes, length ${bytes.length})`);
      }
    }
    function u16() { need(2); const v = dv.getUint16(pos, false); pos += 2; return v; }
    function u32() { need(4); const v = dv.getUint32(pos, false); pos += 4; return v; }
    function i32() { need(4); const v = dv.getInt32(pos, false); pos += 4; return v; }

    const magic = u32();
    if (magic !== BC0_MAGIC) {
      throw new Error(`Invalid .bc0 magic 0x${magic.toString(16).toUpperCase().padStart(8, '0')} (expected 0xC0C0FFEE)`);
    }
    const version = u16();

    const intCount = u16();
    const intPool = new Int32Array(intCount);
    for (let i = 0; i < intCount; i++) intPool[i] = i32();

    const stringCount = u16();
    need(stringCount);
    const stringPool = bytes.slice(pos, pos + stringCount);
    pos += stringCount;

    const fnCount = u16();
    const functions = [];
    for (let i = 0; i < fnCount; i++) {
      const numArgs = u16();
      const numVars = u16();
      const codeLength = u16();
      need(codeLength);
      const code = bytes.slice(pos, pos + codeLength);
      pos += codeLength;
      functions.push({ id: i, numArgs, numVars, codeLength, code });
    }

    const nativeCount = u16();
    const natives = [];
    for (let i = 0; i < nativeCount; i++) {
      const numArgs = u16();
      const fti = u16();
      natives.push({ numArgs, functionTableIndex: fti });
    }

    return {
      magic,
      version,
      intPool,
      stringPool,
      functions,
      natives,
      byteLength: bytes.length,
    };
  }

  // -------------------------------------------------------------------------
  // C0Disassembler (matches src/c0vm_disasm.c output exactly)
  // -------------------------------------------------------------------------
  function formatInstruction(code, pc) {
    const op = code[pc];
    let cur = pc + 1;
    let mnemonic = '';

    switch (op) {
      case OP.NOP: mnemonic = 'nop'; break;
      case OP.ACONST_NULL: mnemonic = 'aconst_null'; break;
      case OP.BIPUSH: {
        const b = toSigned8(code[cur++]);
        mnemonic = `bipush ${b}`;
        break;
      }
      case OP.ILDC: {
        const idx = (code[cur] << 8) | code[cur + 1];
        cur += 2;
        mnemonic = `ildc int_pool[${idx}]`;
        break;
      }
      case OP.ALDC: {
        const idx = (code[cur] << 8) | code[cur + 1];
        cur += 2;
        mnemonic = `aldc str_pool[${idx}]`;
        break;
      }
      case OP.VLOAD: {
        const i = code[cur++];
        mnemonic = `vload V[${i}]`;
        break;
      }
      case OP.VSTORE: {
        const i = code[cur++];
        mnemonic = `vstore V[${i}]`;
        break;
      }
      case OP.POP: mnemonic = 'pop'; break;
      case OP.POP2: mnemonic = 'pop2'; break;
      case OP.DUP: mnemonic = 'dup'; break;
      case OP.SWAP: mnemonic = 'swap'; break;
      case OP.IADD: mnemonic = 'iadd'; break;
      case OP.ISUB: mnemonic = 'isub'; break;
      case OP.IMUL: mnemonic = 'imul'; break;
      case OP.IDIV: mnemonic = 'idiv'; break;
      case OP.IREM: mnemonic = 'irem'; break;
      case OP.INEG: mnemonic = 'ineg'; break;
      case OP.ISHL: mnemonic = 'ishl'; break;
      case OP.ISHR: mnemonic = 'ishr'; break;
      case OP.IUSHR: mnemonic = 'iushr'; break;
      case OP.IAND: mnemonic = 'iand'; break;
      case OP.IOR: mnemonic = 'ior'; break;
      case OP.IXOR: mnemonic = 'ixor'; break;

      case OP.IFEQ:
      case OP.IFNE:
      case OP.IFLT:
      case OP.IFGE:
      case OP.IFGT:
      case OP.IFLE:
      case OP.IF_ICMPEQ:
      case OP.IF_ICMPNE:
      case OP.IF_ICMPLT:
      case OP.IF_ICMPGE:
      case OP.IF_ICMPGT:
      case OP.IF_ICMPLE:
      case OP.ACMPEQ:
      case OP.ACMPNE:
      case OP.GOTO: {
        const off = toSigned16((code[cur] << 8) | code[cur + 1]);
        cur += 2;
        const target = pc + off;
        const names = {
          [OP.IFEQ]: 'ifeq',
          [OP.IFNE]: 'ifne',
          [OP.IFLT]: 'iflt',
          [OP.IFGE]: 'ifge',
          [OP.IFGT]: 'ifgt',
          [OP.IFLE]: 'ifle',
          [OP.IF_ICMPEQ]: 'if_icmpeq',
          [OP.IF_ICMPNE]: 'if_icmpne',
          [OP.IF_ICMPLT]: 'if_icmplt',
          [OP.IF_ICMPGE]: 'if_icmpge',
          [OP.IF_ICMPGT]: 'if_icmpgt',
          [OP.IF_ICMPLE]: 'if_icmple',
          [OP.ACMPEQ]: 'acmpeq',
          [OP.ACMPNE]: 'acmpne',
          [OP.GOTO]: 'goto',
        };
        const hex = (target >= 0 ? target : 0).toString(16).padStart(4, '0');
        mnemonic = `${names[op]} ${off} (target: ${hex})`;
        break;
      }
      case OP.INVOKESTATIC: {
        const fidx = (code[cur] << 8) | code[cur + 1];
        cur += 2;
        mnemonic = `invokestatic fn_${fidx}`;
        break;
      }
      case OP.INVOKENATIVE: {
        const nidx = (code[cur] << 8) | code[cur + 1];
        cur += 2;
        mnemonic = `invokenative native_${nidx}`;
        break;
      }
      case OP.RETURN: mnemonic = 'return'; break;
      case OP.ATHROW: mnemonic = 'athrow'; break;
      case OP.NEW: {
        const s = code[cur++];
        mnemonic = `new size=${s}`;
        break;
      }
      case OP.NEWARRAY: {
        const s = code[cur++];
        mnemonic = `newarray elt_size=${s}`;
        break;
      }
      case OP.ARRAYLENGTH: mnemonic = 'arraylength'; break;
      case OP.AADDS: mnemonic = 'aadds'; break;
      case OP.AADDF: {
        const f = code[cur++];
        mnemonic = `aaddf offset=${f}`;
        break;
      }
      case OP.GETFIELD: {
        const off = (code[cur] << 8) | code[cur + 1];
        cur += 2;
        mnemonic = `getfield offset=${off}`;
        break;
      }
      case OP.PUTFIELD: {
        const off = (code[cur] << 8) | code[cur + 1];
        cur += 2;
        mnemonic = `putfield offset=${off}`;
        break;
      }
      case OP.IMLOAD: mnemonic = 'imload'; break;
      case OP.IMSTORE: mnemonic = 'imstore'; break;
      case OP.AMLOAD: mnemonic = 'amload'; break;
      case OP.AMSTORE: mnemonic = 'amstore'; break;
      case OP.CHECKTAG: cur += 2; mnemonic = 'checktag'; break;
      case OP.HASTAG: cur += 2; mnemonic = 'hastag'; break;
      default:
        mnemonic = `unknown (0x${op.toString(16).toUpperCase().padStart(2, '0')})`;
        break;
    }

    return { mnemonic, nextPc: cur, opcode: op };
  }

  function disassembleFunction(fn, fnName) {
    const instructions = [];
    let pc = 0;
    while (pc < fn.codeLength) {
      const { mnemonic, nextPc } = formatInstruction(fn.code, pc);
      instructions.push({ pc, mnemonic });
      pc = nextPc;
    }
    return {
      id: fn.id,
      name: fnName || (fn.id === 0 ? '_c0_main' : 'fn'),
      num_args: fn.numArgs,
      num_vars: fn.numVars,
      code_length: fn.codeLength,
      instructions,
    };
  }

  // -------------------------------------------------------------------------
  // C0VM Runtime (55-opcode live bytecode interpreter + deterministic tracer)
  // -------------------------------------------------------------------------
  function makeInt(i) { return { k: 0, i: i | 0, p: null }; }
  function makePtr(p) { return { k: 1, i: 0, p }; }
  const NULL_PTR = Object.freeze({ kind: 'null', addr: 'NULL' });

  function serializeVal(v) {
    if (v.k === 0) return { type: 'int', val: v.i | 0 };
    if (!v.p || v.p.kind === 'null') return { type: 'ptr', addr: 'NULL' };
    return { type: 'ptr', addr: v.p.addr };
  }

  function serializeHeap(heapBlocks) {
    const out = new Array(heapBlocks.length);
    for (let i = 0; i < heapBlocks.length; i++) {
      const hb = heapBlocks[i];
      if (hb.kind === 'array') {
        const len = Math.min(hb.count, 16);
        const elems = new Array(len);
        for (let e = 0; e < len; e++) {
          if (hb.eltSize === 4) elems[e] = hb.data[e] | 0;
          else if (hb.eltSize === 1) elems[e] = toSigned8(hb.data[e]);
          else elems[e] = 0;
        }
        out[i] = {
          id: hb.id,
          kind: 'array',
          addr: hb.addr,
          count: hb.count,
          elt_size: hb.eltSize,
          elements: elems,
        };
      } else {
        out[i] = {
          id: hb.id,
          kind: 'struct',
          addr: hb.addr,
          size: hb.size,
        };
      }
    }
    return out;
  }

  function ptrEqual(a, b) {
    const an = !a || a.kind === 'null';
    const bn = !b || b.kind === 'null';
    if (an && bn) return true;
    if (an || bn) return false;
    return a.addr === b.addr;
  }

  function executeBC0(bc0, options) {
    const opts = options || {};
    const trace = opts.trace !== false;
    const maxTraceSteps = opts.maxTraceSteps || DEFAULT_MAX_TRACE_STEPS;
    const maxCycles = opts.maxCycles || (trace ? maxTraceSteps * 2 : 50000000);
    const fnNames = opts.fnNames || null;
    const sourceMaps = opts.sourceMaps || null;

    if (!bc0 || !bc0.functions || bc0.functions.length === 0) {
      throw new Error('no functions in bytecode file');
    }
    const mainFn = bc0.functions[0];
    if (mainFn.numArgs !== 0) {
      throw new Error('_c0_main must take 0 arguments');
    }

    const intPool = bc0.intPool;
    const strPool = bc0.stringPool;
    const fns = bc0.functions;
    const natives = bc0.natives;

    const fnMeta = trace
      ? fns.map((fn) => disassembleFunction(fn, fnNames && fnNames[fn.id] ? fnNames[fn.id] : null))
      : null;

    const nativeTableMeta = trace
      ? natives.map((n, idx) => ({
          id: idx,
          name: NATIVE_NAMES_BY_FTI[n.functionTableIndex] || `native_fti_${n.functionTableIndex}`,
          num_args: n.numArgs,
          fti: n.functionTableIndex,
        }))
      : null;

    const stringTableMeta = {};
    if (trace && strPool.length > 0) {
      let off = 0;
      while (off < strPool.length) {
        const s = readCString(strPool, off);
        stringTableMeta[String(off)] = s;
        let end = off;
        while (end < strPool.length && strPool[end] !== 0) end++;
        off = end + 1;
      }
    }

    const intTableMeta = trace ? Array.from(intPool) : null;

    const heapBlocks = [];
    let nextHeapId = 1;
    let nextExtId = 1;
    let stdout = '';
    const steps = trace ? [] : null;
    let truncated = false;
    let trapError = null;
    let instructionsExecuted = 0;

    function allocExtStr(s) {
      return { kind: 'ext', id: nextExtId++, addr: `ext#${nextExtId - 1}`, value: s };
    }

    function strFromVal(v) {
      if (!v || v.k !== 1 || !v.p || v.p.kind === 'null') {
        throw new Error('null pointer dereference (string)');
      }
      if (v.p.kind === 'str' || v.p.kind === 'ext') return v.p.value;
      throw new Error(`expected string pointer, got ${v.p.addr}`);
    }

    function checkNull(p, ctx) {
      if (!p || p.kind === 'null') {
        throw new Error(`null pointer dereference${ctx ? ' (' + ctx + ')' : ''}`);
      }
    }

    function checkDiv(d) {
      if (d === 0) throw new Error('division by zero');
    }

    function checkShift(s) {
      if (s < 0 || s >= 32) throw new Error(`shift amount ${s} out of range [0, 31]`);
    }

    function callNative(fti, args) {
      switch (fti) {
        case 0: { // print
          const s = strFromVal(args[0]);
          stdout += s;
          return makeInt(0);
        }
        case 1: { // println
          const s = strFromVal(args[0]);
          stdout += s + '\n';
          return makeInt(0);
        }
        case 2: { // printint
          stdout += String(args[0].i | 0);
          return makeInt(0);
        }
        case 3: { // printbool
          stdout += args[0].i ? 'true' : 'false';
          return makeInt(0);
        }
        case 4: { // printchar
          stdout += String.fromCharCode(args[0].i & 0xFF);
          return makeInt(0);
        }
        case 5: { // readline
          return makePtr(allocExtStr(''));
        }
        case 6: { // string_length
          return makeInt(strFromVal(args[0]).length);
        }
        case 7: { // string_charat
          const s = strFromVal(args[0]);
          const i = args[1].i | 0;
          if (i < 0 || i >= s.length) throw new Error(`string_charat: index ${i} out of bounds (len=${s.length})`);
          return makeInt(s.charCodeAt(i));
        }
        case 8: { // string_compare
          const a = strFromVal(args[0]);
          const b = strFromVal(args[1]);
          return makeInt(a < b ? -1 : a > b ? 1 : 0);
        }
        case 9: { // string_equal
          return makeInt(strFromVal(args[0]) === strFromVal(args[1]) ? 1 : 0);
        }
        case 10: { // string_sub
          const s = strFromVal(args[0]);
          const lo = args[1].i | 0;
          const hi = args[2].i | 0;
          if (lo < 0 || hi < lo || hi > s.length) {
            throw new Error(`string_sub: [${lo}, ${hi}) out of range for length ${s.length}`);
          }
          return makePtr(allocExtStr(s.slice(lo, hi)));
        }
        case 11: { // string_join
          return makePtr(allocExtStr(strFromVal(args[0]) + strFromVal(args[1])));
        }
        case 12: // string_fromchar
        case 19: { // char_to_string
          return makePtr(allocExtStr(String.fromCharCode(args[0].i & 0xFF)));
        }
        case 16: { // int_to_string
          return makePtr(allocExtStr(String(args[0].i | 0)));
        }
        case 17: { // string_to_int
          const s = strFromVal(args[0]);
          if (!/^-?\d+$/.test(s.trim())) throw new Error(`string_to_int: cannot parse "${s}"`);
          return makeInt(parseInt(s.trim(), 10) | 0);
        }
        case 18: { // bool_to_string
          return makePtr(allocExtStr(args[0].i ? 'true' : 'false'));
        }
        case 20: { // abort
          throw new Error(`abort called: ${args[0] && args[0].p && args[0].p.value ? args[0].p.value : '(no message)'}`);
        }
        case 21: { // assert
          if (!args[0].i) {
            throw new Error(`assertion failed: ${args[1] && args[1].p && args[1].p.value ? args[1].p.value : '(no message)'}`);
          }
          return makeInt(0);
        }
        case 22: { // error
          throw new Error(`error: ${args[0] && args[0].p && args[0].p.value ? args[0].p.value : '(error)'}`);
        }
        case 23: // args_argc
        case 25: // flush
          return makeInt(0);
        default:
          throw new Error(`unsupported native function_table_index ${fti}`);
      }
    }

    function makeFrame(fnId, fn, args) {
      const V = new Array(fn.numVars);
      for (let i = 0; i < fn.numVars; i++) V[i] = makeInt(0);
      if (args) {
        for (let i = 0; i < fn.numArgs; i++) V[i] = args[i];
      }
      return {
        fnId,
        P: fn.code,
        pc: 0,
        V,
        numVars: fn.numVars,
        S: [],
      };
    }

    // Fast path for non-tracing benchmarks (pure integer arrays, zero per-step object alloc)
    if (!trace) {
      const t0 = (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
      let fr = makeFrame(0, mainFn, null);
      const callStack = [fr];
      // Use flat Int32Array for operand stack on fast path
      let S = new Int32Array(Math.max(64, mainFn.codeLength));
      let sp = 0;
      let V = new Int32Array(Math.max(1, mainFn.numVars));
      let P = mainFn.code;
      let pc = 0;
      const framesFast = [{ P, pc: 0, V, S, sp: 0 }];

      while (true) {
        if (instructionsExecuted >= maxCycles) {
          truncated = true;
          break;
        }
        if (pc >= P.length) throw new Error(`PC out of bounds (${pc} >= ${P.length})`);
        const op = P[pc++];
        instructionsExecuted++;
        switch (op) {
          case OP.NOP: break;
          case OP.BIPUSH: S[sp++] = toSigned8(P[pc++]); break;
          case OP.ILDC: {
            const idx = (P[pc] << 8) | P[pc + 1]; pc += 2;
            S[sp++] = intPool[idx];
            break;
          }
          case OP.VLOAD: S[sp++] = V[P[pc++]]; break;
          case OP.VSTORE: V[P[pc++]] = S[--sp]; break;
          case OP.POP: sp--; break;
          case OP.DUP: { const v = S[sp - 1]; S[sp++] = v; break; }
          case OP.SWAP: { const a = S[sp - 1], b = S[sp - 2]; S[sp - 2] = a; S[sp - 1] = b; break; }
          case OP.IADD: { const y = S[--sp], x = S[--sp]; S[sp++] = (x + y) | 0; break; }
          case OP.ISUB: { const y = S[--sp], x = S[--sp]; S[sp++] = (x - y) | 0; break; }
          case OP.IMUL: { const y = S[--sp], x = S[--sp]; S[sp++] = Math.imul(x, y); break; }
          case OP.IDIV: {
            const y = S[--sp], x = S[--sp];
            checkDiv(y);
            if (x === -2147483648 && y === -1) throw new Error('integer overflow: INT_MIN / -1');
            S[sp++] = (x / y) | 0;
            break;
          }
          case OP.IREM: {
            const y = S[--sp], x = S[--sp];
            checkDiv(y);
            if (x === -2147483648 && y === -1) throw new Error('integer overflow: INT_MIN % -1');
            S[sp++] = (x % y) | 0;
            break;
          }
          case OP.INEG: S[sp - 1] = (-S[sp - 1]) | 0; break;
          case OP.ISHL: { const y = S[--sp], x = S[--sp]; checkShift(y); S[sp++] = x << y; break; }
          case OP.ISHR: { const y = S[--sp], x = S[--sp]; checkShift(y); S[sp++] = x >> y; break; }
          case OP.IUSHR: { const y = S[--sp], x = S[--sp]; checkShift(y); S[sp++] = (x >>> y) | 0; break; }
          case OP.IAND: { const y = S[--sp], x = S[--sp]; S[sp++] = x & y; break; }
          case OP.IOR: { const y = S[--sp], x = S[--sp]; S[sp++] = x | y; break; }
          case OP.IXOR: { const y = S[--sp], x = S[--sp]; S[sp++] = x ^ y; break; }
          case OP.IFEQ: { const off = toSigned16((P[pc] << 8) | P[pc + 1]); pc += 2; if (S[--sp] === 0) pc = pc - 3 + off; break; }
          case OP.IFNE: { const off = toSigned16((P[pc] << 8) | P[pc + 1]); pc += 2; if (S[--sp] !== 0) pc = pc - 3 + off; break; }
          case OP.IFLT: { const off = toSigned16((P[pc] << 8) | P[pc + 1]); pc += 2; if (S[--sp] < 0) pc = pc - 3 + off; break; }
          case OP.IFGE: { const off = toSigned16((P[pc] << 8) | P[pc + 1]); pc += 2; if (S[--sp] >= 0) pc = pc - 3 + off; break; }
          case OP.IFGT: { const off = toSigned16((P[pc] << 8) | P[pc + 1]); pc += 2; if (S[--sp] > 0) pc = pc - 3 + off; break; }
          case OP.IFLE: { const off = toSigned16((P[pc] << 8) | P[pc + 1]); pc += 2; if (S[--sp] <= 0) pc = pc - 3 + off; break; }
          case OP.IF_ICMPEQ: { const off = toSigned16((P[pc] << 8) | P[pc + 1]); pc += 2; const b = S[--sp], a = S[--sp]; if (a === b) pc = pc - 3 + off; break; }
          case OP.IF_ICMPNE: { const off = toSigned16((P[pc] << 8) | P[pc + 1]); pc += 2; const b = S[--sp], a = S[--sp]; if (a !== b) pc = pc - 3 + off; break; }
          case OP.IF_ICMPLT: { const off = toSigned16((P[pc] << 8) | P[pc + 1]); pc += 2; const b = S[--sp], a = S[--sp]; if (a < b) pc = pc - 3 + off; break; }
          case OP.IF_ICMPGE: { const off = toSigned16((P[pc] << 8) | P[pc + 1]); pc += 2; const b = S[--sp], a = S[--sp]; if (a >= b) pc = pc - 3 + off; break; }
          case OP.IF_ICMPGT: { const off = toSigned16((P[pc] << 8) | P[pc + 1]); pc += 2; const b = S[--sp], a = S[--sp]; if (a > b) pc = pc - 3 + off; break; }
          case OP.IF_ICMPLE: { const off = toSigned16((P[pc] << 8) | P[pc + 1]); pc += 2; const b = S[--sp], a = S[--sp]; if (a <= b) pc = pc - 3 + off; break; }
          case OP.GOTO: { const off = toSigned16((P[pc] << 8) | P[pc + 1]); pc += 2; pc = pc - 3 + off; break; }
          case OP.INVOKESTATIC: {
            const fidx = (P[pc] << 8) | P[pc + 1]; pc += 2;
            const callee = fns[fidx];
            if (!callee) throw new Error(`invokestatic: function index ${fidx} out of range`);
            if (framesFast.length >= MAX_CALL_DEPTH) throw new Error(`call stack overflow (max depth ${MAX_CALL_DEPTH})`);
            const cur = framesFast[framesFast.length - 1];
            cur.pc = pc; cur.sp = sp;
            const nV = new Int32Array(Math.max(1, callee.numVars));
            for (let i = callee.numArgs - 1; i >= 0; i--) nV[i] = S[--sp];
            cur.sp = sp;
            P = callee.code; pc = 0; V = nV;
            S = new Int32Array(Math.max(32, callee.codeLength)); sp = 0;
            framesFast.push({ P, pc, V, S, sp });
            break;
          }
          case OP.RETURN: {
            const rv = S[--sp];
            framesFast.pop();
            if (framesFast.length === 0) {
              const t1 = (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
              const elapsedMs = Math.max(0.001, t1 - t0);
              return {
                returnValue: rv | 0,
                instructionsExecuted,
                elapsedMs,
                mips: (instructionsExecuted / (elapsedMs / 1000)) / 1e6,
                truncated,
              };
            }
            const caller = framesFast[framesFast.length - 1];
            P = caller.P; pc = caller.pc; V = caller.V; S = caller.S; sp = caller.sp;
            S[sp++] = rv;
            break;
          }
          default:
            // Fall back cleanly if heap/string/native opcodes hit in fast path
            return { fallback: true };
        }
      }
      const t1 = (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
      const elapsedMs = Math.max(0.001, t1 - t0);
      return {
        returnValue: 0,
        instructionsExecuted,
        elapsedMs,
        mips: (instructionsExecuted / (elapsedMs / 1000)) / 1e6,
        truncated,
      };
    }

    // Tracing path (full 45 opcodes, deterministic symbolic heap IDs)
    let fr = makeFrame(0, mainFn, null);
    const callStack = [fr];
    let returnValue = 0;

    function pop(f) {
      if (f.S.length === 0) throw new Error('operand stack underflow');
      return f.S.pop();
    }
    function peek(f) {
      if (f.S.length === 0) throw new Error('operand stack underflow (peek)');
      return f.S[f.S.length - 1];
    }

    try {
      while (true) {
        if (instructionsExecuted >= maxCycles) {
          truncated = true;
          break;
        }
        const curPc = fr.pc;
        if (curPc >= fr.P.length) {
          throw new Error(`program counter out of bounds (pc=${curPc}, code_length=${fr.P.length})`);
        }
        const { mnemonic } = formatInstruction(fr.P, curPc);

        if (steps.length < maxTraceSteps) {
          steps.push({
            step: steps.length,
            fn_id: fr.fnId,
            pc: curPc,
            mnemonic,
            stack: fr.S.map(serializeVal),
            call_stack: callStack.map((f) => ({
              fn_id: f.fnId,
              pc: f.pc,
              locals: f.V.map(serializeVal),
            })),
            heap: serializeHeap(heapBlocks),
            stdout,
          });
        } else {
          truncated = true;
          // Stop recording snapshots; keep running up to maxCycles to capture returnValue/stdout
          // Wait: break if too large so browser stays instant
          if (instructionsExecuted >= maxTraceSteps) break;
        }

        const op = fr.P[fr.pc++];
        instructionsExecuted++;

        switch (op) {
          case OP.NOP:
            break;
          case OP.ACONST_NULL:
            fr.S.push(makePtr(NULL_PTR));
            break;
          case OP.BIPUSH: {
            const b = toSigned8(fr.P[fr.pc++]);
            fr.S.push(makeInt(b));
            break;
          }
          case OP.ILDC: {
            const idx = (fr.P[fr.pc] << 8) | fr.P[fr.pc + 1];
            fr.pc += 2;
            if (idx >= intPool.length) throw new Error(`ildc: index ${idx} out of range (int_count=${intPool.length})`);
            fr.S.push(makeInt(intPool[idx]));
            break;
          }
          case OP.ALDC: {
            const idx = (fr.P[fr.pc] << 8) | fr.P[fr.pc + 1];
            fr.pc += 2;
            if (idx >= strPool.length) throw new Error(`aldc: index ${idx} out of range (string_count=${strPool.length})`);
            const val = readCString(strPool, idx);
            fr.S.push(makePtr({ kind: 'str', offset: idx, addr: `str#${idx}`, value: val }));
            break;
          }
          case OP.VLOAD: {
            const i = fr.P[fr.pc++];
            if (i >= fr.numVars) throw new Error(`vload: slot V[${i}] out of range (num_vars=${fr.numVars})`);
            fr.S.push(fr.V[i]);
            break;
          }
          case OP.VSTORE: {
            const i = fr.P[fr.pc++];
            if (i >= fr.numVars) throw new Error(`vstore: slot V[${i}] out of range (num_vars=${fr.numVars})`);
            fr.V[i] = pop(fr);
            break;
          }
          case OP.POP:
            pop(fr);
            break;
          case OP.POP2:
            pop(fr);
            pop(fr);
            break;
          case OP.DUP:
            fr.S.push(peek(fr));
            break;
          case OP.SWAP: {
            const a = pop(fr);
            const b = pop(fr);
            fr.S.push(a);
            fr.S.push(b);
            break;
          }
          case OP.IADD: {
            const y = pop(fr), x = pop(fr);
            fr.S.push(makeInt((x.i + y.i) | 0));
            break;
          }
          case OP.ISUB: {
            const y = pop(fr), x = pop(fr);
            fr.S.push(makeInt((x.i - y.i) | 0));
            break;
          }
          case OP.IMUL: {
            const y = pop(fr), x = pop(fr);
            fr.S.push(makeInt(Math.imul(x.i, y.i)));
            break;
          }
          case OP.IDIV: {
            const y = pop(fr), x = pop(fr);
            checkDiv(y.i);
            if (x.i === -2147483648 && y.i === -1) throw new Error('integer overflow: INT_MIN / -1');
            fr.S.push(makeInt((x.i / y.i) | 0));
            break;
          }
          case OP.IREM: {
            const y = pop(fr), x = pop(fr);
            checkDiv(y.i);
            if (x.i === -2147483648 && y.i === -1) throw new Error('integer overflow: INT_MIN % -1');
            fr.S.push(makeInt((x.i % y.i) | 0));
            break;
          }
          case OP.INEG: {
            const x = pop(fr);
            fr.S.push(makeInt((-x.i) | 0));
            break;
          }
          case OP.ISHL: {
            const y = pop(fr), x = pop(fr);
            checkShift(y.i);
            fr.S.push(makeInt(x.i << y.i));
            break;
          }
          case OP.ISHR: {
            const y = pop(fr), x = pop(fr);
            checkShift(y.i);
            fr.S.push(makeInt(y.i === 0 ? x.i : (x.i >> y.i)));
            break;
          }
          case OP.IUSHR: {
            const y = pop(fr), x = pop(fr);
            checkShift(y.i);
            fr.S.push(makeInt((x.i >>> y.i) | 0));
            break;
          }
          case OP.IAND: {
            const y = pop(fr), x = pop(fr);
            fr.S.push(makeInt(x.i & y.i));
            break;
          }
          case OP.IOR: {
            const y = pop(fr), x = pop(fr);
            fr.S.push(makeInt(x.i | y.i));
            break;
          }
          case OP.IXOR: {
            const y = pop(fr), x = pop(fr);
            fr.S.push(makeInt(x.i ^ y.i));
            break;
          }
          case OP.IFEQ:
          case OP.IFNE:
          case OP.IFLT:
          case OP.IFGE:
          case OP.IFGT:
          case OP.IFLE: {
            const off = toSigned16((fr.P[fr.pc] << 8) | fr.P[fr.pc + 1]);
            fr.pc += 2;
            const v = pop(fr).i;
            let take = false;
            if (op === OP.IFEQ) take = v === 0;
            else if (op === OP.IFNE) take = v !== 0;
            else if (op === OP.IFLT) take = v < 0;
            else if (op === OP.IFGE) take = v >= 0;
            else if (op === OP.IFGT) take = v > 0;
            else if (op === OP.IFLE) take = v <= 0;
            if (take) fr.pc = (fr.pc - 3 + off) & 0xFFFF;
            break;
          }
          case OP.IF_ICMPEQ:
          case OP.IF_ICMPNE:
          case OP.IF_ICMPLT:
          case OP.IF_ICMPGE:
          case OP.IF_ICMPGT:
          case OP.IF_ICMPLE: {
            const off = toSigned16((fr.P[fr.pc] << 8) | fr.P[fr.pc + 1]);
            fr.pc += 2;
            const b = pop(fr).i, a = pop(fr).i;
            let take = false;
            if (op === OP.IF_ICMPEQ) take = a === b;
            else if (op === OP.IF_ICMPNE) take = a !== b;
            else if (op === OP.IF_ICMPLT) take = a < b;
            else if (op === OP.IF_ICMPGE) take = a >= b;
            else if (op === OP.IF_ICMPGT) take = a > b;
            else if (op === OP.IF_ICMPLE) take = a <= b;
            if (take) fr.pc = (fr.pc - 3 + off) & 0xFFFF;
            break;
          }
          case OP.ACMPEQ:
          case OP.ACMPNE: {
            const off = toSigned16((fr.P[fr.pc] << 8) | fr.P[fr.pc + 1]);
            fr.pc += 2;
            const b = pop(fr).p, a = pop(fr).p;
            const eq = ptrEqual(a, b);
            if ((op === OP.ACMPEQ && eq) || (op === OP.ACMPNE && !eq)) {
              fr.pc = (fr.pc - 3 + off) & 0xFFFF;
            }
            break;
          }
          case OP.GOTO: {
            const off = toSigned16((fr.P[fr.pc] << 8) | fr.P[fr.pc + 1]);
            fr.pc += 2;
            fr.pc = (fr.pc - 3 + off) & 0xFFFF;
            break;
          }
          case OP.NEW: {
            const size = fr.P[fr.pc++];
            const id = nextHeapId++;
            const blk = {
              id,
              kind: 'struct',
              addr: `heap#${id}`,
              size,
              fields: Object.create(null),
              bytes: new Uint8Array(Math.max(1, size)),
            };
            heapBlocks.push(blk);
            fr.S.push(makePtr(blk));
            break;
          }
          case OP.NEWARRAY: {
            const eltSize = fr.P[fr.pc++];
            const count = pop(fr).i;
            if (count < 0) throw new Error(`cannot allocate array with negative count ${count}`);
            const id = nextHeapId++;
            const data = eltSize === 4 ? new Int32Array(Math.max(1, count)) :
                         eltSize === 1 ? new Uint8Array(Math.max(1, count)) :
                         new Array(Math.max(1, count)).fill(makeInt(0));
            const blk = {
              id,
              kind: 'array',
              addr: `heap#${id}`,
              count,
              eltSize,
              data,
            };
            heapBlocks.push(blk);
            fr.S.push(makePtr(blk));
            break;
          }
          case OP.ARRAYLENGTH: {
            const arr = pop(fr).p;
            checkNull(arr, 'arraylength');
            if (arr.kind !== 'array') throw new Error(`arraylength: expected array, got ${arr.addr}`);
            fr.S.push(makeInt(arr.count));
            break;
          }
          case OP.AADDS: {
            const idx = pop(fr).i;
            const arr = pop(fr).p;
            checkNull(arr, 'aadds');
            if (arr.kind !== 'array') throw new Error(`aadds: expected array, got ${arr.addr}`);
            if (idx < 0 || idx >= arr.count) {
              throw new Error(`array index ${idx} out of bounds (count=${arr.count})`);
            }
            fr.S.push(makePtr({ kind: 'elem', array: arr, index: idx, addr: `${arr.addr}[${idx}]` }));
            break;
          }
          case OP.AADDF: {
            const off = fr.P[fr.pc++];
            const ptr = pop(fr).p;
            checkNull(ptr, 'aaddf');
            if (ptr.kind !== 'struct') throw new Error(`aaddf: expected struct, got ${ptr.addr}`);
            fr.S.push(makePtr({ kind: 'field', struct: ptr, offset: off, addr: `${ptr.addr}+${off}` }));
            break;
          }
          case OP.GETFIELD: {
            const off = (fr.P[fr.pc] << 8) | fr.P[fr.pc + 1];
            fr.pc += 2;
            const ptr = pop(fr).p;
            checkNull(ptr, 'getfield');
            fr.S.push(ptr.fields && ptr.fields[off] ? ptr.fields[off] : makeInt(0));
            break;
          }
          case OP.PUTFIELD: {
            const off = (fr.P[fr.pc] << 8) | fr.P[fr.pc + 1];
            fr.pc += 2;
            const val = pop(fr);
            const ptr = pop(fr).p;
            checkNull(ptr, 'putfield');
            if (ptr.fields) ptr.fields[off] = val;
            break;
          }
          case OP.IMLOAD: {
            const addr = pop(fr).p;
            checkNull(addr, 'imload');
            if (addr.kind === 'elem') {
              const a = addr.array;
              if (a.eltSize === 4) fr.S.push(makeInt(a.data[addr.index] | 0));
              else if (a.eltSize === 1) fr.S.push(makeInt(toSigned8(a.data[addr.index])));
              else fr.S.push(makeInt(a.data[addr.index].i | 0));
            } else if (addr.kind === 'field') {
              const st = addr.struct;
              if (addr.offset + 4 <= st.bytes.length) {
                const dv = new DataView(st.bytes.buffer);
                fr.S.push(makeInt(dv.getInt32(addr.offset, true)));
              } else {
                fr.S.push(st.fields[addr.offset] ? st.fields[addr.offset] : makeInt(0));
              }
            } else if (addr.kind === 'struct' && addr.bytes.length >= 4) {
              const dv = new DataView(addr.bytes.buffer);
              fr.S.push(makeInt(dv.getInt32(0, true)));
            } else {
              throw new Error(`imload: invalid address ${addr.addr}`);
            }
            break;
          }
          case OP.IMSTORE: {
            const val = pop(fr);
            const addr = pop(fr).p;
            checkNull(addr, 'imstore');
            if (addr.kind === 'elem') {
              const a = addr.array;
              if (a.eltSize === 4) a.data[addr.index] = val.i | 0;
              else if (a.eltSize === 1) a.data[addr.index] = val.i & 0xFF;
              else a.data[addr.index] = makeInt(val.i);
            } else if (addr.kind === 'field') {
              const st = addr.struct;
              if (addr.offset + 4 <= st.bytes.length) {
                const dv = new DataView(st.bytes.buffer);
                dv.setInt32(addr.offset, val.i | 0, true);
              }
              st.fields[addr.offset] = makeInt(val.i);
            } else if (addr.kind === 'struct' && addr.bytes.length >= 4) {
              const dv = new DataView(addr.bytes.buffer);
              dv.setInt32(0, val.i | 0, true);
              addr.fields[0] = makeInt(val.i);
            } else {
              throw new Error(`imstore: invalid address ${addr.addr}`);
            }
            break;
          }
          case OP.AMLOAD: {
            const addr = pop(fr).p;
            checkNull(addr, 'amload');
            if (addr.kind === 'elem' && addr.array.eltSize >= 8) {
              fr.S.push(addr.array.data[addr.index] || makePtr(NULL_PTR));
            } else if (addr.kind === 'field') {
              fr.S.push(addr.struct.fields[addr.offset] || makePtr(NULL_PTR));
            } else {
              fr.S.push(makePtr(NULL_PTR));
            }
            break;
          }
          case OP.AMSTORE: {
            const val = pop(fr);
            const addr = pop(fr).p;
            checkNull(addr, 'amstore');
            if (addr.kind === 'elem') {
              addr.array.data[addr.index] = val;
            } else if (addr.kind === 'field') {
              addr.struct.fields[addr.offset] = val;
            }
            break;
          }
          case OP.INVOKESTATIC: {
            const fidx = (fr.P[fr.pc] << 8) | fr.P[fr.pc + 1];
            fr.pc += 2;
            if (fidx >= fns.length) throw new Error(`invokestatic: function index ${fidx} out of range`);
            const callee = fns[fidx];
            const args = new Array(callee.numArgs);
            for (let i = callee.numArgs - 1; i >= 0; i--) args[i] = pop(fr);
            if (callStack.length >= MAX_CALL_DEPTH) {
              throw new Error(`call stack overflow (max depth ${MAX_CALL_DEPTH})`);
            }
            fr = makeFrame(fidx, callee, args);
            callStack.push(fr);
            break;
          }
          case OP.INVOKENATIVE: {
            const nidx = (fr.P[fr.pc] << 8) | fr.P[fr.pc + 1];
            fr.pc += 2;
            if (nidx >= natives.length) throw new Error(`invokenative: native index ${nidx} out of range`);
            const ni = natives[nidx];
            const args = new Array(ni.numArgs);
            for (let i = ni.numArgs - 1; i >= 0; i--) args[i] = pop(fr);
            const rv = callNative(ni.functionTableIndex, args);
            fr.S.push(rv);
            break;
          }
          case OP.RETURN: {
            const rv = pop(fr);
            callStack.pop();
            if (callStack.length === 0) {
              returnValue = rv.k === 0 ? (rv.i | 0) : 0;
              return {
                functions: fnMeta,
                steps,
                return_value: returnValue,
                truncated: false,
                trap_error: null,
                runtime: 'js-c0vm',
                instructions_executed: instructionsExecuted,
                native_table: nativeTableMeta,
                string_table: stringTableMeta,
                int_table: intTableMeta,
                source_map: sourceMaps,
              };
            }
            fr = callStack[callStack.length - 1];
            fr.S.push(rv);
            break;
          }
          case OP.ATHROW: {
            const msgV = pop(fr);
            const msg = (msgV.k === 1 && msgV.p && msgV.p.value) ? msgV.p.value : '(no message)';
            throw new Error(`user-level abort: ${msg}`);
          }
          case OP.CHECKTAG:
          case OP.HASTAG:
            fr.pc += 2;
            break;
          default:
            throw new Error(`unknown opcode 0x${op.toString(16).toUpperCase().padStart(2, '0')} at pc=${fr.pc - 1}`);
        }
      }
    } catch (err) {
      trapError = err && err.message ? err.message : String(err);
    }

    return {
      functions: fnMeta,
      steps,
      return_value: (truncated || trapError) ? null : returnValue,
      truncated,
      trap_error: trapError,
      runtime: 'js-c0vm',
      instructions_executed: instructionsExecuted,
      native_table: nativeTableMeta,
      string_table: stringTableMeta,
      int_table: intTableMeta,
      source_map: sourceMaps,
    };
  }

  // -------------------------------------------------------------------------
  // C0Compiler (JS port of c0c.py + int[] / alloc_array / a[i] / \length(a))
  // -------------------------------------------------------------------------
  const KEYWORDS = new Set([
    'int', 'bool', 'string', 'char', 'void',
    'if', 'else', 'while', 'for', 'return',
    'true', 'false', 'NULL', 'alloc_array',
  ]);

  function tokenizeC0(src) {
    const tokens = [];
    let i = 0;
    let line = 1;
    const len = src.length;

    while (i < len) {
      const ch = src[i];
      if (ch === '\n') { line++; i++; continue; }
      if (ch === ' ' || ch === '\t' || ch === '\r') { i++; continue; }
      if (ch === '/' && src[i + 1] === '/') {
        while (i < len && src[i] !== '\n') i++;
        continue;
      }
      if (ch === '/' && src[i + 1] === '*') {
        i += 2;
        while (i < len && !(src[i] === '*' && src[i + 1] === '/')) {
          if (src[i] === '\n') line++;
          i++;
        }
        if (i >= len) throw new Error(`Line ${line}: unterminated block comment`);
        i += 2;
        continue;
      }
      if (ch === '#' && src.slice(i, i + 4) === '#use') {
        while (i < len && src[i] !== '\n') i++;
        continue;
      }
      if (ch === '\\' && src.slice(i, i + 7) === '\\length') {
        tokens.push({ kind: 'LENGTH', val: '\\length', line });
        i += 7;
        continue;
      }
      if (ch === '"') {
        let j = i + 1;
        let out = '';
        while (j < len && src[j] !== '"') {
          if (src[j] === '\\') {
            j++;
            if (j >= len) throw new Error(`Line ${line}: unterminated string literal`);
            const e = src[j];
            if (e === 'n') out += '\n';
            else if (e === 't') out += '\t';
            else if (e === 'r') out += '\r';
            else out += e;
            j++;
          } else {
            if (src[j] === '\n') line++;
            out += src[j++];
          }
        }
        if (j >= len) throw new Error(`Line ${line}: unterminated string literal`);
        tokens.push({ kind: 'STRING', val: out, line });
        i = j + 1;
        continue;
      }
      if (ch === "'") {
        let j = i + 1;
        let c = '';
        if (src[j] === '\\') {
          j++;
          const e = src[j++];
          c = e === 'n' ? '\n' : e === 't' ? '\t' : e === '0' ? '\0' : e;
        } else {
          c = src[j++];
        }
        if (src[j] !== "'") throw new Error(`Line ${line}: malformed char literal`);
        tokens.push({ kind: 'CHAR', val: c, line });
        i = j + 1;
        continue;
      }
      if (/[0-9]/.test(ch)) {
        let j = i;
        if (ch === '0' && (src[i + 1] === 'x' || src[i + 1] === 'X')) {
          j += 2;
          while (j < len && /[0-9a-fA-F]/.test(src[j])) j++;
        } else {
          while (j < len && /[0-9]/.test(src[j])) j++;
        }
        tokens.push({ kind: 'NUM', val: src.slice(i, j), line });
        i = j;
        continue;
      }
      if (/[A-Za-z_]/.test(ch)) {
        let j = i;
        while (j < len && /[A-Za-z0-9_]/.test(src[j])) j++;
        const word = src.slice(i, j);
        tokens.push({ kind: KEYWORDS.has(word) ? word.toUpperCase() : 'ID', val: word, line });
        i = j;
        continue;
      }
      const two = src.slice(i, i + 2);
      if (['&&', '||', '==', '!=', '<=', '>=', '<<', '>>', '+=', '-=', '*=', '/=', '%=', '&=', '|=', '^='].includes(two)) {
        tokens.push({ kind: 'OP', val: two, line });
        i += 2;
        continue;
      }
      if ('+-*/%&|^~<>!(){}[];,='.includes(ch)) {
        tokens.push({ kind: 'OP', val: ch, line });
        i++;
        continue;
      }
      throw new Error(`Line ${line}: unexpected character '${ch}'`);
    }
    tokens.push({ kind: 'EOF', val: '', line });
    return tokens;
  }

  function isTypeStart(t) {
    return t && (t.kind === 'INT' || t.kind === 'BOOL' || t.kind === 'STRING' || t.kind === 'CHAR' || t.kind === 'VOID');
  }

  function compileC0(src) {
    const tokens = tokenizeC0(src);
    const intPool = [];
    const stringPoolBytes = [];
    const stringOffsets = new Map();
    const nativePool = [];
    const nativeIdxByName = {};
    const fnIndex = {};
    const fnParams = {};

    function addInt(v) {
      const i = v | 0;
      const existing = intPool.indexOf(i);
      if (existing >= 0) return existing;
      intPool.push(i);
      return intPool.length - 1;
    }

    function addString(s) {
      if (stringOffsets.has(s)) return stringOffsets.get(s);
      const offset = stringPoolBytes.length;
      const enc = encodeUtf8(s);
      for (let i = 0; i < enc.length; i++) stringPoolBytes.push(enc[i]);
      stringPoolBytes.push(0);
      stringOffsets.set(s, offset);
      return offset;
    }

    function getOrAddNative(name) {
      if (Object.prototype.hasOwnProperty.call(nativeIdxByName, name)) {
        return nativeIdxByName[name];
      }
      const spec = NATIVE_SPECS[name];
      const idx = nativePool.length;
      nativePool.push({ numArgs: spec.args, functionTableIndex: spec.fti });
      nativeIdxByName[name] = idx;
      return idx;
    }

    // Pass 1: collect function signatures
    const sigs = [];
    let p = 0;
    while (tokens[p].kind !== 'EOF') {
      if (!isTypeStart(tokens[p])) {
        throw new Error(`Line ${tokens[p].line}: expected function return type, got '${tokens[p].val}'`);
      }
      p++;
      if (tokens[p].val === '[' && tokens[p + 1] && tokens[p + 1].val === ']') p += 2;
      if (tokens[p].kind !== 'ID') {
        throw new Error(`Line ${tokens[p].line}: expected function name, got '${tokens[p].val}'`);
      }
      const fname = tokens[p++].val;
      if (tokens[p].val !== '(') {
        throw new Error(`Line ${tokens[p].line}: expected '(' after function name '${fname}'`);
      }
      p++;
      const params = [];
      while (tokens[p].val !== ')') {
        if (!isTypeStart(tokens[p])) {
          throw new Error(`Line ${tokens[p].line}: expected parameter type in '${fname}', got '${tokens[p].val}'`);
        }
        p++;
        if (tokens[p].val === '[' && tokens[p + 1] && tokens[p + 1].val === ']') p += 2;
        if (tokens[p].kind !== 'ID') {
          throw new Error(`Line ${tokens[p].line}: expected parameter name in '${fname}', got '${tokens[p].val}'`);
        }
        params.push(tokens[p++].val);
        if (tokens[p].val === ',') p++;
        else if (tokens[p].val !== ')') {
          throw new Error(`Line ${tokens[p].line}: expected ',' or ')' in parameter list of '${fname}'`);
        }
      }
      p++; // ')'
      if (tokens[p].val === ';') {
        p++;
        continue;
      }
      if (tokens[p].val !== '{') {
        throw new Error(`Line ${tokens[p].line}: expected '{' starting body of '${fname}'`);
      }
      let depth = 1;
      p++;
      while (depth > 0) {
        if (tokens[p].kind === 'EOF') throw new Error(`Line ${tokens[p].line}: unclosed '{' in function '${fname}'`);
        if (tokens[p].val === '{') depth++;
        else if (tokens[p].val === '}') depth--;
        p++;
      }
      if (sigs.some((s) => s.name === fname)) {
        throw new Error(`Duplicate function definition '${fname}'`);
      }
      sigs.push({ name: fname, params });
    }

    if (sigs.length === 0) {
      throw new Error('No function definitions found (expected at least int main())');
    }
    const ordered = sigs.slice().sort((a, b) => (a.name === 'main' ? -1 : b.name === 'main' ? 1 : 0));
    if (ordered[0].name !== 'main') {
      throw new Error("Missing entry point function 'int main()'");
    }
    if (ordered[0].params.length !== 0) {
      throw new Error("Entry point 'main()' must take 0 arguments");
    }
    ordered.forEach((s, idx) => {
      fnIndex[s.name] = idx;
      fnParams[s.name] = s.params.length;
    });

    function compileFunction(fname, params, bodyStart) {
      const code = [];
      const sourceMap = {};
      let curLine = tokens[bodyStart] ? tokens[bodyStart].line : 1;
      const locals = new Map();
      let numVars = 0;

      function declare(name) {
        if (locals.has(name)) return locals.get(name);
        const slot = numVars++;
        locals.set(name, slot);
        return slot;
      }
      function local(name, line) {
        if (!locals.has(name)) throw new Error(`Line ${line}: undeclared variable '${name}'`);
        return locals.get(name);
      }

      params.forEach(declare);

      function emit(...bs) {
        if (bs.length > 0 && curLine > 0) sourceMap[code.length] = curLine;
        for (let k = 0; k < bs.length; k++) code.push(bs[k] & 0xFF);
      }
      function emitInt(v) {
        const iv = v | 0;
        if (iv >= -128 && iv <= 127) emit(OP.BIPUSH, iv & 0xFF);
        else {
          const idx = addInt(iv);
          emit(OP.ILDC, (idx >> 8) & 0xFF, idx & 0xFF);
        }
      }
      function emitJump(op) {
        const pos = code.length;
        emit(op, 0, 0);
        return pos;
      }
      function patchJump(pos) {
        const off = code.length - pos;
        if (off < -32768 || off > 32767) throw new Error('Jump offset out of 16-bit range');
        code[pos + 1] = (off >> 8) & 0xFF;
        code[pos + 2] = off & 0xFF;
      }
      function emitGoto(target) {
        const off = target - code.length;
        if (off < -32768 || off > 32767) throw new Error('Goto offset out of 16-bit range');
        emit(OP.GOTO, (off >> 8) & 0xFF, off & 0xFF);
      }

      let pos = bodyStart;
      function expect(val) {
        if (tokens[pos].val !== val) {
          throw new Error(`Line ${tokens[pos].line}: expected '${val}', got '${tokens[pos].val || 'EOF'}'`);
        }
        pos++;
      }

      function compileBlock() {
        expect('{');
        while (tokens[pos].val !== '}') {
          if (tokens[pos].kind === 'EOF') throw new Error(`Line ${tokens[pos].line}: unclosed '{'`);
          compileStmt();
        }
        expect('}');
      }

      function compileStmt() {
        const t = tokens[pos];
        curLine = t.line;
        if (isTypeStart(t)) {
          pos++;
          if (tokens[pos].val === '[' && tokens[pos + 1] && tokens[pos + 1].val === ']') pos += 2;
          if (tokens[pos].kind !== 'ID') throw new Error(`Line ${tokens[pos].line}: expected variable name`);
          const vname = tokens[pos++].val;
          const slot = declare(vname);
          if (tokens[pos].val === '=') {
            pos++;
            compileExpr();
            curLine = t.line;
            emit(OP.VSTORE, slot);
          }
          expect(';');
          return;
        }
        if (t.kind === 'ID' && tokens[pos + 1].val === '[') {
          const slot = local(t.val, t.line);
          pos += 2;
          emit(OP.VLOAD, slot);
          compileExpr();
          expect(']');
          curLine = t.line;
          emit(OP.AADDS);
          expect('=');
          compileExpr();
          curLine = t.line;
          emit(OP.IMSTORE);
          expect(';');
          return;
        }
        if (t.kind === 'ID' && tokens[pos + 1].val === '=') {
          const slot = local(t.val, t.line);
          pos += 2;
          compileExpr();
          curLine = t.line;
          emit(OP.VSTORE, slot);
          expect(';');
          return;
        }
        const compOps = {
          '+=': OP.IADD, '-=': OP.ISUB, '*=': OP.IMUL, '/=': OP.IDIV,
          '%=': OP.IREM, '&=': OP.IAND, '|=': OP.IOR, '^=': OP.IXOR,
        };
        if (t.kind === 'ID' && compOps[tokens[pos + 1].val]) {
          const slot = local(t.val, t.line);
          const bop = compOps[tokens[pos + 1].val];
          pos += 2;
          emit(OP.VLOAD, slot);
          compileExpr();
          curLine = t.line;
          emit(bop);
          emit(OP.VSTORE, slot);
          expect(';');
          return;
        }
        if (t.kind === 'RETURN') {
          pos++;
          if (tokens[pos].val !== ';') compileExpr();
          else { curLine = t.line; emitInt(0); }
          expect(';');
          curLine = t.line;
          emit(OP.RETURN);
          return;
        }
        if (t.kind === 'IF') {
          pos++;
          expect('(');
          compileExpr();
          expect(')');
          curLine = t.line;
          const jFalse = emitJump(OP.IFEQ);
          compileBlock();
          if (tokens[pos].kind === 'ELSE') {
            const elseLine = tokens[pos].line;
            pos++;
            curLine = elseLine;
            const jEnd = emitJump(OP.GOTO);
            patchJump(jFalse);
            if (tokens[pos].kind === 'IF') compileStmt();
            else compileBlock();
            patchJump(jEnd);
          } else {
            patchJump(jFalse);
          }
          return;
        }
        if (t.kind === 'WHILE') {
          pos++;
          expect('(');
          const loopTop = code.length;
          compileExpr();
          expect(')');
          curLine = t.line;
          const jOut = emitJump(OP.IFEQ);
          compileBlock();
          curLine = t.line;
          emitGoto(loopTop);
          patchJump(jOut);
          return;
        }
        if (t.kind === 'FOR') {
          pos++;
          expect('(');
          if (tokens[pos].val !== ';') compileStmt();
          else pos++;
          const loopTop = code.length;
          let jOut = null;
          if (tokens[pos].val !== ';') {
            compileExpr();
            curLine = t.line;
            jOut = emitJump(OP.IFEQ);
          }
          expect(';');
          const updStart = pos;
          let depth = 0;
          while (!(tokens[pos].val === ')' && depth === 0)) {
            if (tokens[pos].kind === 'EOF') throw new Error(`Line ${tokens[pos].line}: unclosed for(...)`);
            if (tokens[pos].val === '(') depth++;
            if (tokens[pos].val === ')') depth--;
            pos++;
          }
          const updEnd = pos;
          expect(')');
          compileBlock();
          if (updEnd > updStart) {
            const savedPos = pos;
            const savedTok = tokens[updEnd];
            tokens[updEnd] = { kind: 'OP', val: ';', line: savedTok.line };
            pos = updStart;
            compileStmt();
            tokens[updEnd] = savedTok;
            pos = savedPos;
          }
          curLine = t.line;
          emitGoto(loopTop);
          if (jOut !== null) patchJump(jOut);
          return;
        }
        if (t.val === '{') { compileBlock(); return; }
        compileExpr();
        curLine = t.line;
        emit(OP.POP);
        expect(';');
      }

      function compileExpr() { parseOr(); }
      function parseOr() {
        parseAnd();
        while (tokens[pos].val === '||') {
          const opLine = tokens[pos].line;
          pos++;
          curLine = opLine;
          emit(OP.DUP);
          const j = emitJump(OP.IFNE);
          emit(OP.POP);
          parseAnd();
          patchJump(j);
        }
      }
      function parseAnd() {
        parseEq();
        while (tokens[pos].val === '&&') {
          const opLine = tokens[pos].line;
          pos++;
          curLine = opLine;
          emit(OP.DUP);
          const j = emitJump(OP.IFEQ);
          emit(OP.POP);
          parseEq();
          patchJump(j);
        }
      }
      function parseEq() {
        parseCmp();
        while (tokens[pos].val === '==' || tokens[pos].val === '!=') {
          const opLine = tokens[pos].line;
          const op = tokens[pos++].val;
          parseCmp();
          curLine = opLine;
          emit(OP.ISUB);
          const jt = emitJump(op === '==' ? OP.IFEQ : OP.IFNE);
          emitInt(0);
          const je = emitJump(OP.GOTO);
          patchJump(jt);
          emitInt(1);
          patchJump(je);
        }
      }
      function parseCmp() {
        parseBitOr();
        const cmpMap = { '<': OP.IF_ICMPGE, '<=': OP.IF_ICMPGT, '>': OP.IF_ICMPLE, '>=': OP.IF_ICMPLT };
        while (cmpMap[tokens[pos].val]) {
          const opLine = tokens[pos].line;
          const op = tokens[pos++].val;
          parseBitOr();
          curLine = opLine;
          const jf = emitJump(cmpMap[op]);
          emitInt(1);
          const je = emitJump(OP.GOTO);
          patchJump(jf);
          emitInt(0);
          patchJump(je);
        }
      }
      function parseBitOr() {
        parseBitXor();
        while (tokens[pos].val === '|') { const l = tokens[pos].line; pos++; parseBitXor(); curLine = l; emit(OP.IOR); }
      }
      function parseBitXor() {
        parseBitAnd();
        while (tokens[pos].val === '^') { const l = tokens[pos].line; pos++; parseBitAnd(); curLine = l; emit(OP.IXOR); }
      }
      function parseBitAnd() {
        parseShift();
        while (tokens[pos].val === '&') { const l = tokens[pos].line; pos++; parseShift(); curLine = l; emit(OP.IAND); }
      }
      function parseShift() {
        parseAdd();
        while (tokens[pos].val === '<<' || tokens[pos].val === '>>') {
          const l = tokens[pos].line;
          const op = tokens[pos++].val;
          parseAdd();
          curLine = l;
          emit(op === '<<' ? OP.ISHL : OP.ISHR);
        }
      }
      function parseAdd() {
        parseMul();
        while (tokens[pos].val === '+' || tokens[pos].val === '-') {
          const l = tokens[pos].line;
          const op = tokens[pos++].val;
          parseMul();
          curLine = l;
          emit(op === '+' ? OP.IADD : OP.ISUB);
        }
      }
      function parseMul() {
        parseUnary();
        while (tokens[pos].val === '*' || tokens[pos].val === '/' || tokens[pos].val === '%') {
          const l = tokens[pos].line;
          const op = tokens[pos++].val;
          parseUnary();
          curLine = l;
          emit(op === '*' ? OP.IMUL : op === '/' ? OP.IDIV : OP.IREM);
        }
      }
      function parseUnary() {
        const t = tokens[pos];
        if (t.val === '-') { pos++; parseUnary(); curLine = t.line; emit(OP.INEG); }
        else if (t.val === '!') {
          pos++; parseUnary();
          curLine = t.line;
          const jt = emitJump(OP.IFEQ);
          emitInt(0);
          const je = emitJump(OP.GOTO);
          patchJump(jt); emitInt(1); patchJump(je);
        } else if (t.val === '~') {
          pos++; parseUnary(); curLine = t.line; emitInt(-1); emit(OP.IXOR);
        } else parsePrimary();
      }
      function parsePrimary() {
        const t = tokens[pos];
        curLine = t.line;
        if (t.kind === 'NUM') {
          pos++;
          const v = t.val.startsWith('0x') || t.val.startsWith('0X') ? parseInt(t.val, 16) : parseInt(t.val, 10);
          emitInt(v);
          return;
        }
        if (t.kind === 'TRUE') { pos++; emitInt(1); return; }
        if (t.kind === 'FALSE') { pos++; emitInt(0); return; }
        if (t.kind === 'NULL') { pos++; emit(OP.ACONST_NULL); return; }
        if (t.kind === 'STRING') {
          pos++;
          const off = addString(t.val);
          emit(OP.ALDC, (off >> 8) & 0xFF, off & 0xFF);
          return;
        }
        if (t.kind === 'CHAR') {
          pos++;
          emitInt(t.val.charCodeAt(0));
          return;
        }
        if (t.kind === 'LENGTH') {
          pos++; expect('('); compileExpr(); expect(')'); emit(OP.ARRAYLENGTH);
          return;
        }
        if (t.kind === 'ALLOC_ARRAY') {
          pos++; expect('(');
          if (!isTypeStart(tokens[pos])) throw new Error(`Line ${tokens[pos].line}: expected element type in alloc_array`);
          const et = tokens[pos++].kind;
          expect(',');
          compileExpr();
          expect(')');
          emit(OP.NEWARRAY, et === 'CHAR' ? 1 : 4);
          return;
        }
        if (t.val === '(') {
          pos++; compileExpr(); expect(')'); return;
        }
        if (t.kind === 'ID') {
          const name = t.val;
          pos++;
          if (tokens[pos].val === '(') {
            pos++;
            let argc = 0;
            while (tokens[pos].val !== ')') {
              compileExpr();
              argc++;
              if (tokens[pos].val === ',') pos++;
              else if (tokens[pos].val !== ')') {
                throw new Error(`Line ${tokens[pos].line}: expected ',' or ')' in call to '${name}'`);
              }
            }
            expect(')');
            if (Object.prototype.hasOwnProperty.call(NATIVE_SPECS, name)) {
              const spec = NATIVE_SPECS[name];
              if (argc !== spec.args) {
                throw new Error(`Line ${t.line}: '${name}' expects ${spec.args} arg(s), got ${argc}`);
              }
              curLine = t.line;
              const ni = getOrAddNative(name);
              emit(OP.INVOKENATIVE, (ni >> 8) & 0xFF, ni & 0xFF);
            } else if (Object.prototype.hasOwnProperty.call(fnIndex, name)) {
              if (argc !== fnParams[name]) {
                throw new Error(`Line ${t.line}: '${name}' expects ${fnParams[name]} arg(s), got ${argc}`);
              }
              curLine = t.line;
              const fi = fnIndex[name];
              emit(OP.INVOKESTATIC, (fi >> 8) & 0xFF, fi & 0xFF);
            } else {
              throw new Error(`Line ${t.line}: unknown function '${name}'`);
            }
            return;
          }
          const slot = local(name, t.line);
          curLine = t.line;
          emit(OP.VLOAD, slot);
          if (tokens[pos].val === '[') {
            pos++;
            compileExpr();
            expect(']');
            curLine = t.line;
            emit(OP.AADDS);
            emit(OP.IMLOAD);
          }
          return;
        }
        throw new Error(`Line ${t.line}: unexpected token '${t.val || 'EOF'}'`);
      }

      compileBlock();
      if (code.length === 0 || code[code.length - 1] !== OP.RETURN) {
        emitInt(0);
        emit(OP.RETURN);
      }
      return {
        name: fname,
        numArgs: params.length,
        numVars,
        code: new Uint8Array(code),
        sourceMap,
        endPos: pos,
      };
    }

    // Pass 2: compile bodies
    const compiledByName = {};
    p = 0;
    while (tokens[p].kind !== 'EOF') {
      p++; // ret type
      if (tokens[p].val === '[' && tokens[p + 1] && tokens[p + 1].val === ']') p += 2;
      const fname = tokens[p++].val;
      p++; // '('
      const params = [];
      while (tokens[p].val !== ')') {
        p++; // type
        if (tokens[p].val === '[' && tokens[p + 1] && tokens[p + 1].val === ']') p += 2;
        params.push(tokens[p++].val);
        if (tokens[p].val === ',') p++;
      }
      p++; // ')'
      if (tokens[p].val === ';') { p++; continue; }
      const fc = compileFunction(fname, params, p);
      compiledByName[fname] = fc;
      p = fc.endPos;
    }

    const orderedFns = ordered.map((s) => compiledByName[s.name]);
    const fnNames = orderedFns.map((f, i) => (i === 0 ? '_c0_main' : f.name));

    // Assemble .bc0 binary
    let totalSize = 4 + 2 + 2 + intPool.length * 4 + 2 + stringPoolBytes.length + 2;
    orderedFns.forEach((f) => { totalSize += 6 + f.code.length; });
    totalSize += 2 + nativePool.length * 4;

    const out = new Uint8Array(totalSize);
    const dv = new DataView(out.buffer);
    let o = 0;
    dv.setUint32(o, BC0_MAGIC, false); o += 4;
    dv.setUint16(o, 0, false); o += 2;
    dv.setUint16(o, intPool.length, false); o += 2;
    for (let i = 0; i < intPool.length; i++) { dv.setInt32(o, intPool[i], false); o += 4; }
    dv.setUint16(o, stringPoolBytes.length, false); o += 2;
    out.set(stringPoolBytes, o); o += stringPoolBytes.length;
    dv.setUint16(o, orderedFns.length, false); o += 2;
    orderedFns.forEach((f) => {
      dv.setUint16(o, f.numArgs, false); o += 2;
      dv.setUint16(o, f.numVars, false); o += 2;
      dv.setUint16(o, f.code.length, false); o += 2;
      out.set(f.code, o); o += f.code.length;
    });
    dv.setUint16(o, nativePool.length, false); o += 2;
    nativePool.forEach((n) => {
      dv.setUint16(o, n.numArgs, false); o += 2;
      dv.setUint16(o, n.functionTableIndex, false); o += 2;
    });

    return {
      bytes: out,
      bc0: parseBC0(out),
      fnNames,
      sourceMaps: orderedFns.map((f) => f.sourceMap),
      stats: {
        bytes: out.length,
        functions: orderedFns.length,
        ints: intPool.length,
        strings: stringPoolBytes.length,
        natives: nativePool.length,
      },
    };
  }

  // Build loop(iterations) bytecode directly for fast in-browser MIPS benchmark
  function makeLoopBenchBC0(iterations) {
    const iters = Math.max(100, iterations | 0);
    const code = [
      OP.BIPUSH, 0,
      OP.VSTORE, 0,         // s = 0
      OP.BIPUSH, 0,
      OP.VSTORE, 1,         // i = 0
      // loop top at pc=8
      OP.VLOAD, 1,          // 8: i
      OP.ILDC, 0, 0,        // 10: int_pool[0] = iters
      OP.IF_ICMPGE, 0, 21,  // 13: exit at 13+21=34
      OP.VLOAD, 0,          // 16: s
      OP.VLOAD, 1,          // 18: i
      OP.IADD,              // 20
      OP.VSTORE, 0,         // 21: s += i
      OP.VLOAD, 1,          // 23: i
      OP.BIPUSH, 1,         // 25
      OP.IADD,              // 27
      OP.VSTORE, 1,         // 28: i += 1
      OP.GOTO, 0xFF, 0xEA,  // 30: goto -22 -> 30-22=8
      OP.VLOAD, 0,          // 33? wait recalc:
    ];
    // Careful PC recount:
    // 0: bipush 0 (2) -> 2
    // 2: vstore 0 (2) -> 4
    // 4: bipush 0 (2) -> 6
    // 6: vstore 1 (2) -> 8
    // 8: vload 1  (2) -> 10
    // 10: ildc 0  (3) -> 13
    // 13: if_icmpge +21 (3) -> 16  (target = 13 + 21 = 34)
    // 16: vload 0 (2) -> 18
    // 18: vload 1 (2) -> 20
    // 20: iadd    (1) -> 21
    // 21: vstore 0 (2) -> 23
    // 23: vload 1 (2) -> 25
    // 25: bipush 1 (2) -> 27
    // 27: iadd    (1) -> 28
    // 28: vstore 1 (2) -> 30
    // 30: goto -22 (3) -> 33  (target = 30 - 22 = 8)
    // 33: vload 0 (2) -> 35
    // 35: return  (1) -> 36
    // So if_icmpge offset = 33 - 13 = 20!
    const exactCode = new Uint8Array([
      OP.BIPUSH, 0,
      OP.VSTORE, 0,
      OP.BIPUSH, 0,
      OP.VSTORE, 1,
      OP.VLOAD, 1,
      OP.ILDC, 0, 0,
      OP.IF_ICMPGE, 0, 20,
      OP.VLOAD, 0,
      OP.VLOAD, 1,
      OP.IADD,
      OP.VSTORE, 0,
      OP.VLOAD, 1,
      OP.BIPUSH, 1,
      OP.IADD,
      OP.VSTORE, 1,
      OP.GOTO, 0xFF, 0xEA,
      OP.VLOAD, 0,
      OP.RETURN,
    ]);
    return {
      magic: BC0_MAGIC,
      version: 0,
      intPool: new Int32Array([iters]),
      stringPool: new Uint8Array(0),
      functions: [{ id: 0, numArgs: 0, numVars: 2, codeLength: exactCode.length, code: exactCode }],
      natives: [],
      byteLength: exactCode.length + 22,
    };
  }

  // Safe watch expression evaluator (NO eval / new Function)
  function evalWatchExpr(expr, step) {
    const raw = (expr || '').trim();
    if (!raw) return { ok: false, error: 'empty' };
    if (!step) return { ok: false, error: 'no step' };

    const topFrame = step.call_stack && step.call_stack.length > 0
      ? step.call_stack[step.call_stack.length - 1]
      : null;

    // Tokenize watch expression
    const toks = [];
    let i = 0;
    while (i < raw.length) {
      const c = raw[i];
      if (/\s/.test(c)) { i++; continue; }
      if (/[+\-*/%()]/.test(c)) { toks.push({ k: 'op', v: c }); i++; continue; }
      if (/[0-9]/.test(c)) {
        let j = i;
        while (j < raw.length && /[0-9]/.test(raw[j])) j++;
        toks.push({ k: 'num', v: parseInt(raw.slice(i, j), 10) });
        i = j;
        continue;
      }
      // Match heap#N[idx], heap#N.length, V[idx], S[idx], S[top], S[len], pc, depth, step
      const rest = raw.slice(i);
      let m;
      if ((m = rest.match(/^heap#(\d+)\[(\d+)\]/))) {
        const hid = parseInt(m[1], 10), idx = parseInt(m[2], 10);
        const blk = (step.heap || []).find((h) => h.id === hid || h.addr === `heap#${hid}`);
        if (!blk) return { ok: false, error: `heap#${hid} not allocated` };
        if (blk.kind !== 'array' || !blk.elements) return { ok: false, error: `heap#${hid} not indexable` };
        if (idx < 0 || idx >= blk.elements.length) return { ok: false, error: `index ${idx} out of bounds` };
        toks.push({ k: 'val', v: { type: 'int', val: blk.elements[idx] } });
        i += m[0].length;
        continue;
      }
      if ((m = rest.match(/^heap#(\d+)\.length\b/))) {
        const hid = parseInt(m[1], 10);
        const blk = (step.heap || []).find((h) => h.id === hid || h.addr === `heap#${hid}`);
        if (!blk) return { ok: false, error: `heap#${hid} not allocated` };
        if (blk.count === undefined) return { ok: false, error: `heap#${hid} has no length` };
        toks.push({ k: 'val', v: { type: 'int', val: blk.count } });
        i += m[0].length;
        continue;
      }
      if ((m = rest.match(/^heap#(\d+)\b/))) {
        const hid = parseInt(m[1], 10);
        const blk = (step.heap || []).find((h) => h.id === hid || h.addr === `heap#${hid}`);
        if (!blk) return { ok: false, error: `heap#${hid} not allocated` };
        toks.push({ k: 'ptr', v: { type: 'ptr', addr: blk.addr } });
        i += m[0].length;
        continue;
      }
      if ((m = rest.match(/^V\[(\d+)\]/))) {
        const idx = parseInt(m[1], 10);
        if (!topFrame || !topFrame.locals || idx >= topFrame.locals.length) {
          return { ok: false, error: `V[${idx}] out of scope` };
        }
        const lv = topFrame.locals[idx];
        toks.push(lv.type === 'int' ? { k: 'val', v: lv } : { k: 'ptr', v: lv });
        i += m[0].length;
        continue;
      }
      if ((m = rest.match(/^S\[top\]/))) {
        if (!step.stack || step.stack.length === 0) return { ok: false, error: 'stack empty' };
        const sv = step.stack[step.stack.length - 1];
        toks.push(sv.type === 'int' ? { k: 'val', v: sv } : { k: 'ptr', v: sv });
        i += m[0].length;
        continue;
      }
      if ((m = rest.match(/^S\[len\]/))) {
        toks.push({ k: 'val', v: { type: 'int', val: step.stack ? step.stack.length : 0 } });
        i += m[0].length;
        continue;
      }
      if ((m = rest.match(/^S\[(\d+)\]/))) {
        const idx = parseInt(m[1], 10);
        if (!step.stack || idx >= step.stack.length) return { ok: false, error: `S[${idx}] empty` };
        const sv = step.stack[idx];
        toks.push(sv.type === 'int' ? { k: 'val', v: sv } : { k: 'ptr', v: sv });
        i += m[0].length;
        continue;
      }
      if ((m = rest.match(/^depth\b/))) {
        toks.push({ k: 'val', v: { type: 'int', val: step.call_stack ? step.call_stack.length : 0 } });
        i += m[0].length;
        continue;
      }
      if ((m = rest.match(/^pc\b/))) {
        toks.push({ k: 'val', v: { type: 'int', val: step.pc } });
        i += m[0].length;
        continue;
      }
      if ((m = rest.match(/^step\b|^cycle\b/))) {
        toks.push({ k: 'val', v: { type: 'int', val: step.step } });
        i += m[0].length;
        continue;
      }
      return { ok: false, error: `unknown token '${rest.split(/\s/)[0]}'` };
    }

    if (toks.length === 1 && toks[0].k === 'ptr') {
      return { ok: true, type: 'ptr', value: toks[0].v.addr };
    }

    let p = 0;
    function parseAddExpr() {
      let left = parseMulExpr();
      while (p < toks.length && (toks[p].v === '+' || toks[p].v === '-')) {
        const op = toks[p++].v;
        const right = parseMulExpr();
        left = op === '+' ? ((left + right) | 0) : ((left - right) | 0);
      }
      return left;
    }
    function parseMulExpr() {
      let left = parseAtom();
      while (p < toks.length && (toks[p].v === '*' || toks[p].v === '/' || toks[p].v === '%')) {
        const op = toks[p++].v;
        const right = parseAtom();
        if ((op === '/' || op === '%') && right === 0) throw new Error('div by zero');
        left = op === '*' ? Math.imul(left, right) : op === '/' ? ((left / right) | 0) : ((left % right) | 0);
      }
      return left;
    }
    function parseAtom() {
      const t = toks[p++];
      if (!t) throw new Error('unexpected end');
      if (t.k === 'op' && t.v === '-') return (-parseAtom()) | 0;
      if (t.k === 'op' && t.v === '(') {
        const v = parseAddExpr();
        if (!toks[p] || toks[p].v !== ')') throw new Error("missing ')'");
        p++;
        return v;
      }
      if (t.k === 'num') return t.v | 0;
      if (t.k === 'val') return t.v.val | 0;
      if (t.k === 'ptr') throw new Error('cannot do arithmetic on ptr');
      throw new Error(`unexpected '${t.v}'`);
    }

    try {
      const res = parseAddExpr();
      if (p !== toks.length) return { ok: false, error: 'trailing syntax' };
      return { ok: true, type: 'int', value: String(res) };
    } catch (e) {
      return { ok: false, error: e.message };
    }
  }

  const api = {
    OP,
    NATIVE_SPECS,
    NATIVE_NAMES_BY_FTI,
    base64ToBytes,
    bytesToBase64,
    parseBC0,
    formatInstruction,
    disassembleFunction,
    executeBC0,
    compileC0,
    makeLoopBenchBC0,
    evalWatchExpr,
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
  if (root) {
    root.StackScopeVM = api;
  }
})(typeof window !== 'undefined' ? window : globalThis);
