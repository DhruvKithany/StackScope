// Built-in C0 programs: exact .bc0 binaries (base64), editable inputs, and C0 source
window.STACKSCOPE_PROGRAMS = {
  "factorial": {
    "label": "factorial (recursive call stack)",
    "summary": "Recursive factorial(n) — pushes n+2 activation records and unwinds multiplication.",
    "bc0": "wMD/7gAAAAAAAAACAAAAAAAGEAW4AAGwAAEAAQAUFQCZAA8VABUAEAFkuAABaLAQAbAAAA==",
    "fnNames": [
      "_c0_main",
      "factorial"
    ],
    "defaultWatches": [
      "V[0]",
      "S[top]",
      "depth"
    ],
    "inputs": [
      {
        "key": "n",
        "label": "n",
        "type": "number",
        "value": 5,
        "min": 0,
        "max": 12,
        "hint": "0..12 (int32 max 12!)"
      }
    ],
    "source": "// Recursive factorial — edit & click Compile & Run\nint factorial(int n) {\n  if (n == 0) {\n    return 1;\n  }\n  return n * factorial(n - 1);\n}\n\nint main() {\n  return factorial(5);\n}\n"
  },
  "array_heap": {
    "label": "array_heap (dynamic memory alloc)",
    "summary": "Allocates int[3] on the heap, writes via bounds-checked aadds + imstore, and sums elements.",
    "bc0": "wMD/7gAAAAAAAAABAAAAAQAzEAO8BDYAFQAQAGMQCk8VABABYxAUTxUAEAJjEB5PFQAQAGMuFQAQAWMuYBUAEAJjLmCwAAA=",
    "fnNames": [
      "_c0_main"
    ],
    "defaultWatches": [
      "V[0]",
      "heap#1[0]",
      "heap#1[1]",
      "heap#1[2]"
    ],
    "inputs": [
      {
        "key": "a0",
        "label": "a[0]",
        "type": "number",
        "value": 10,
        "min": -128,
        "max": 127
      },
      {
        "key": "a1",
        "label": "a[1]",
        "type": "number",
        "value": 20,
        "min": -128,
        "max": 127
      },
      {
        "key": "a2",
        "label": "a[2]",
        "type": "number",
        "value": 30,
        "min": -128,
        "max": 127
      }
    ],
    "source": "// Bounds-checked dynamic array on the heap\nint main() {\n  int[] arr = alloc_array(int, 3);\n  arr[0] = 10;\n  arr[1] = 20;\n  arr[2] = 30;\n  return arr[0] + arr[1] + arr[2];\n}\n"
  },
  "collatz": {
    "label": "collatz (arithmetic & branching)",
    "summary": "Counts Collatz (3n+1) stopping time for n and prints result via invokenative.",
    "bc0": "wMD/7gAAAAAAAQAAAgAAAAEAExAbuAABtwAAVxQAALcAAVcQALAAAQACAEwQADYBFQAQAWSaAAgQAKcABRABmQA2FQAQAnAQAGSZAAgQAKcABRABmQANFQAQAmw2AKcADRADFQBoEAFgNgAVARABYDYBp/++FQGwAAIAAQACAAEAAQ==",
    "fnNames": [
      "_c0_main",
      "collatz_steps"
    ],
    "defaultWatches": [
      "V[0]",
      "V[1]",
      "depth"
    ],
    "inputs": [
      {
        "key": "n",
        "label": "n",
        "type": "number",
        "value": 27,
        "min": 1,
        "max": 200,
        "hint": "1..200"
      }
    ],
    "source": "#use <conio>\n\nint collatz_steps(int n) {\n  int steps = 0;\n  while (n != 1) {\n    if (n % 2 == 0) {\n      n = n / 2;\n    } else {\n      n = 3 * n + 1;\n    }\n    steps = steps + 1;\n  }\n  return steps;\n}\n\nint main() {\n  printint(collatz_steps(27));\n  println(\"\");\n  return 0;\n}\n"
  },
  "loop": {
    "label": "loop (counter accumulation)",
    "summary": "Iterative sum from 1..N accumulating into V[0] with loop index in V[1].",
    "bc0": "wMD/7gAAAAAAAAABAAAAAgAjEAA2ABABNgEVARAKowAUFQAVAWA2ABUBEAFgNgGn/+sVALAAAA==",
    "fnNames": [
      "_c0_main"
    ],
    "defaultWatches": [
      "V[0]",
      "V[1]",
      "S[top]"
    ],
    "inputs": [
      {
        "key": "n",
        "label": "N",
        "type": "number",
        "value": 10,
        "min": 0,
        "max": 127,
        "hint": "0..127"
      }
    ],
    "source": "// Iterative sum 1..N\nint main() {\n  int s = 0;\n  int i = 1;\n  while (i <= 10) {\n    s = s + i;\n    i = i + 1;\n  }\n  return s;\n}\n"
  },
  "ifelse": {
    "label": "ifelse (branching)",
    "summary": "Compares two integers with if_icmplt and branches to return 1 or 0.",
    "bc0": "wMD/7gAAAAAAAAABAAAAAAANEAMQBaEABhAAsBABsAAA",
    "fnNames": [
      "_c0_main"
    ],
    "defaultWatches": [
      "S[0]",
      "S[1]",
      "S[top]"
    ],
    "inputs": [
      {
        "key": "a",
        "label": "a",
        "type": "number",
        "value": 3,
        "min": -128,
        "max": 127
      },
      {
        "key": "b",
        "label": "b",
        "type": "number",
        "value": 5,
        "min": -128,
        "max": 127
      }
    ],
    "source": "// Conditional branch (returns 1 if a < b else 0)\nint main() {\n  int a = 3;\n  int b = 5;\n  if (a < b) {\n    return 1;\n  } else {\n    return 0;\n  }\n}\n"
  }
};
window.STACKSCOPE_SNIPPETS = {
  "fibonacci": "// Recursive Fibonacci (n <= 12 recommended)\nint fib(int n) {\n  if (n <= 1) {\n    return n;\n  }\n  return fib(n - 1) + fib(n - 2);\n}\n\nint main() {\n  return fib(8);\n}\n",
  "primes": "#use <conio>\n\nint is_prime(int n) {\n  if (n < 2) { return 0; }\n  int i = 2;\n  while (i * i <= n) {\n    if (n % i == 0) { return 0; }\n    i = i + 1;\n  }\n  return 1;\n}\n\nint main() {\n  int count = 0;\n  for (int n = 2; n <= 30; n += 1) {\n    if (is_prime(n) == 1) {\n      printint(n);\n      print(\" \");\n      count += 1;\n    }\n  }\n  println(\"\");\n  return count;\n}\n",
  "trap_demo": "// Intentional runtime trap: array bounds violation\nint main() {\n  int[] arr = alloc_array(int, 3);\n  arr[0] = 42;\n  return arr[5]; // triggers bounds trap!\n}\n"
};
