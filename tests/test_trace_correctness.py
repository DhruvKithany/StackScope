#!/usr/bin/env python3
"""
Tests for StackScope VM trace correctness:
- invokestatic / return frame behavior & recursion
- locals count matching function num_vars
- built-in program return values, stdout, cycle counts
- snapshot independence (mutating a later snapshot does not affect earlier ones)
"""

import copy
import json
import os
import subprocess
import sys
import tempfile

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
C0VM = os.path.join(ROOT, "c0vm.exe" if os.name == "nt" else "c0vm")


def generate_trace(bc0_path):
    with tempfile.NamedTemporaryFile(suffix=".json", delete=False) as tf:
        trace_path = tf.name
    try:
        res = subprocess.run([C0VM, "-t", trace_path, bc0_path], capture_output=True, text=True)
        assert res.returncode == 0, f"c0vm failed on {bc0_path}: {res.stderr}"
        with open(trace_path, "r", encoding="utf-8") as f:
            return json.load(f)
    finally:
        if os.path.exists(trace_path):
            os.remove(trace_path)


def test_factorial_frames_and_recursion():
    trace = generate_trace(os.path.join(ROOT, "tests", "factorial.bc0"))
    assert trace["return_value"] == 120
    assert len(trace["steps"]) == 52  # cycles 0..51

    # Check function metadata vs locals count
    fn_vars = {fn["id"]: fn["num_vars"] for fn in trace["functions"]}
    assert fn_vars[0] == 0
    assert fn_vars[1] == 1

    for step in trace["steps"]:
        for frame in step["call_stack"]:
            assert len(frame["locals"]) == fn_vars[frame["fn_id"]], (
                f"Step {step['step']}: frame fn_{frame['fn_id']} has {len(frame['locals'])} locals, "
                f"expected {fn_vars[frame['fn_id']]}"
            )

    # Check invokestatic & return transitions
    steps = trace["steps"]
    for i in range(len(steps) - 1):
        cur = steps[i]
        nxt = steps[i + 1]
        if cur["mnemonic"].startswith("invokestatic "):
            callee_id = int(cur["mnemonic"].split("fn_")[1])
            callee_fn = next(f for f in trace["functions"] if f["id"] == callee_id)
            nargs = callee_fn["num_args"]
            assert len(nxt["call_stack"]) == len(cur["call_stack"]) + 1
            # Caller frame frozen at return address (pc + 3)
            caller_nxt = nxt["call_stack"][-2]
            assert caller_nxt["fn_id"] == cur["fn_id"]
            assert caller_nxt["pc"] == cur["pc"] + 3
            # Callee frame starts at pc=0 with popped args in V[0..nargs-1]
            callee_nxt = nxt["call_stack"][-1]
            assert callee_nxt["fn_id"] == callee_id
            assert callee_nxt["pc"] == 0
            expected_args = cur["stack"][-nargs:] if nargs > 0 else []
            assert callee_nxt["locals"][:nargs] == expected_args
        elif cur["mnemonic"] == "return" and len(cur["call_stack"]) > 1:
            assert len(nxt["call_stack"]) == len(cur["call_stack"]) - 1
            ret_val = cur["stack"][-1]
            caller_cur = cur["call_stack"][-2]
            caller_nxt = nxt["call_stack"][-1]
            assert caller_nxt["fn_id"] == caller_cur["fn_id"]
            assert caller_nxt["pc"] == caller_cur["pc"]
            assert nxt["stack"][-1] == ret_val

    # Max recursion depth for factorial(5) is 7 (_c0_main + fn_1(5..0))
    max_depth_step = max(steps, key=lambda s: len(s["call_stack"]))
    assert len(max_depth_step["call_stack"]) == 7
    args_seen = [f["locals"][0]["val"] for f in max_depth_step["call_stack"][1:]]
    assert args_seen == [5, 4, 3, 2, 1, 0]


def test_builtin_demos_and_snapshot_independence():
    expected = {
        "array_heap": {"return_value": 60, "steps": 33, "stdout": ""},
        "collatz": {"return_value": 0, "steps": 2766, "stdout": "111\n"},
        "factorial": {"return_value": 120, "steps": 52, "stdout": ""},
        "ifelse": {"return_value": 1, "steps": 5, "stdout": ""},
        "loop": {"return_value": 55, "steps": 129, "stdout": ""},
    }
    for name, exp in expected.items():
        path = os.path.join(ROOT, "visualizer", "traces", f"{name}.json")
        with open(path, "r", encoding="utf-8") as f:
            trace = json.load(f)
        assert trace["return_value"] == exp["return_value"], f"{name} return_value mismatch"
        assert len(trace["steps"]) == exp["steps"], f"{name} step count mismatch"
        assert trace["steps"][-1]["stdout"] == exp["stdout"], f"{name} stdout mismatch"

        # Symbolic heap IDs only (no raw OS/ASLR hex pointer strings)
        import re
        raw_ptr_re = re.compile(r"^(0x)?[0-9a-fA-F]{8,}$")
        for s in trace["steps"]:
            for h in s["heap"]:
                assert not raw_ptr_re.match(h["addr"]), f"{name}: raw pointer in heap: {h['addr']}"
                assert h["addr"].startswith("heap#"), f"{name}: non-symbolic heap addr: {h['addr']}"
            for v in s["stack"]:
                if v["type"] == "ptr":
                    assert not raw_ptr_re.match(v["addr"]), f"{name}: raw pointer on stack: {v['addr']}"
            for fr in s["call_stack"]:
                for v in fr["locals"]:
                    if v["type"] == "ptr":
                        assert not raw_ptr_re.match(v["addr"]), f"{name}: raw pointer in locals: {v['addr']}"

        if name == "array_heap":
            assert trace["steps"][-1]["heap"] == [
                {"id": 1, "kind": "array", "addr": "heap#1", "count": 3, "elt_size": 4, "elements": [10, 20, 30]}
            ]

        # Snapshot independence: mutating a copy of step N does not affect step 0..N-1
        originals = [copy.deepcopy(s) for s in trace["steps"]]
        if len(trace["steps"]) > 2:
            trace["steps"][-1]["call_stack"][0]["pc"] = 9999
            trace["steps"][-1]["stack"].append({"type": "int", "val": -999})
            for i in range(len(trace["steps"]) - 1):
                assert trace["steps"][i] == originals[i], f"{name}: step {i} mutated!"


if __name__ == "__main__":
    test_factorial_frames_and_recursion()
    test_builtin_demos_and_snapshot_independence()
    print("[PASS] All trace correctness tests passed.")
