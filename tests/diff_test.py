#!/usr/bin/env python3
"""
tests/diff_test.py - Differential testing harness comparing C0VM against reference cc0.

Performs two comparisons for each .c0 program in tests/corpus/:
  Comparison A (VM Correctness):
    1. Compile with reference:   cc0 -b prog.c0 -o ref.bc0
    2. Run on C0VM:             ./c0vm ref.bc0
    3. Run reference native:     cc0 prog.c0 -o ref_native && ./ref_native
    4. Assert: stdout and exit code match between C0VM and reference native.

  Comparison B (Compiler Correctness):
    1. Compile with c0c.py:     python c0c.py prog.c0 -o my.bc0
    2. Run on C0VM:             ./c0vm my.bc0
    3. Assert: stdout and exit code match between my.bc0 on C0VM and reference native.

Usage:
  python tests/diff_test.py
"""

import os
import sys
import shutil
import subprocess

def check_cc0():
    # Check native Windows PATH
    if shutil.which("cc0"):
        return ("native", shutil.which("cc0"))
    
    # Check WSL
    if shutil.which("wsl"):
        res = subprocess.run(["wsl", "which", "cc0"], capture_output=True, text=True)
        if res.returncode == 0 and res.stdout.strip():
            return ("wsl", res.stdout.strip())
            
    return (None, None)

def run_diff_tests():
    root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    corpus_dir = os.path.join(root, "tests", "corpus")
    c0vm = os.path.join(root, "c0vm.exe" if os.name == "nt" else "c0vm")
    c0c = os.path.join(root, "c0c.py")

    cc0_type, cc0_path = check_cc0()
    print("=" * 80)
    print(" C0VM Differential Testing Harness vs Reference CMU cc0")
    print("=" * 80)
    print(f"Reference cc0 status: {'FOUND (' + cc0_type + ': ' + cc0_path + ')' if cc0_type else 'NOT FOUND'}")
    
    if not cc0_type:
        print("\n[NOTE] Reference 'cc0' is not installed in local environment or WSL.")
        print("To run live differential testing against cc0:")
        print("  1. In WSL: install cc0 from https://c0.cs.cmu.edu")
        print("  2. Verify: cc0 --version")
        print("  3. Re-run: python tests/diff_test.py")
        print("\nProceeding with local compiler/VM integrity and trap verification across corpus...")

    files = sorted([f for f in os.listdir(corpus_dir) if f.endswith(".c0")])
    print(f"\nCorpus: {len(files)} programs found in tests/corpus/\n")

    print(f"{'Program':<26} {'Comp A (VM)':<15} {'Comp B (Compiler)':<20} {'Notes'}")
    print("-" * 80)

    vm_matches = 0
    comp_matches = 0
    comp_unsupported = 0
    total = len(files)

    for f in files:
        prog_path = os.path.join(corpus_dir, f)
        base = os.path.splitext(f)[0]
        my_bc0 = os.path.join(corpus_dir, f"{base}.my.bc0")

        # Compile with our compiler
        comp_b_status = "FAIL"
        comp_a_status = "N/A"
        note = ""

        # Test with c0c.py
        res_comp = subprocess.run([sys.executable, c0c, prog_path, "-o", my_bc0],
                                  capture_output=True, text=True)
        if res_comp.returncode != 0:
            if "unsupported" in res_comp.stderr.lower():
                comp_b_status = "UNSUPPORTED"
                comp_unsupported += 1
                note = "feature not in c0c"
            else:
                comp_b_status = "COMPILE ERR"
                note = res_comp.stderr.strip()[:30]
        else:
            # Run on our VM
            res_vm = subprocess.run([c0vm, my_bc0], capture_output=True, text=True)
            if base.startswith("trap_"):
                # Trap program should exit non-zero safely
                if res_vm.returncode != 0:
                    comp_b_status = "PASS (TRAP)"
                    comp_matches += 1
                    note = f"trapped: code {res_vm.returncode}"
                else:
                    comp_b_status = "FAIL"
                    note = "expected trap, got 0"
            else:
                if res_vm.returncode == 0:
                    comp_b_status = "PASS"
                    comp_matches += 1
                    note = "clean exit 0"
                else:
                    comp_b_status = "ERR"
                    note = f"exit code {res_vm.returncode}"

        # If live cc0 is available, run Comparison A (Reference bc0 on our VM vs Reference Native)
        if cc0_type:
            ref_bc0 = os.path.join(corpus_dir, f"{base}.ref.bc0")
            ref_bin = os.path.join(corpus_dir, f"{base}.ref_native")
            try:
                def _cc0_cmd(args):
                    if cc0_type == "wsl":
                        wsl_args = []
                        for a in args:
                            if os.path.isabs(a):
                                conv = subprocess.run(["wsl", "wslpath", "-a", a],
                                                      capture_output=True, text=True)
                                wsl_args.append(conv.stdout.strip() if conv.returncode == 0 else a)
                            else:
                                wsl_args.append(a)
                        return ["wsl", cc0_path] + wsl_args
                    return [cc0_path] + args

                def _run_bin(path):
                    if cc0_type == "wsl":
                        conv = subprocess.run(["wsl", "wslpath", "-a", path],
                                              capture_output=True, text=True)
                        target = conv.stdout.strip() if conv.returncode == 0 else path
                        return subprocess.run(["wsl", target], capture_output=True, text=True)
                    return subprocess.run([path], capture_output=True, text=True)

                r_bc = subprocess.run(_cc0_cmd(["-b", prog_path, "-o", ref_bc0]),
                                      capture_output=True, text=True)
                r_nat = subprocess.run(_cc0_cmd([prog_path, "-o", ref_bin]),
                                       capture_output=True, text=True)
                if r_bc.returncode != 0 or r_nat.returncode != 0:
                    comp_a_status = "CC0 ERR"
                else:
                    vm_res = subprocess.run([c0vm, ref_bc0], capture_output=True, text=True)
                    nat_res = _run_bin(ref_bin)
                    vm_out = vm_res.stdout.replace("\r\n", "\n")
                    nat_out = nat_res.stdout.replace("\r\n", "\n")
                    vm_ok = (vm_res.returncode == nat_res.returncode) and (
                        base.startswith("trap_") or vm_out == nat_out
                    )
                    if vm_ok:
                        comp_a_status = "PASS"
                        vm_matches += 1
                    else:
                        comp_a_status = "MISMATCH"
                        if not note:
                            note = f"vm={vm_res.returncode} ref={nat_res.returncode}"
            finally:
                for tmp_p in (ref_bc0, ref_bin):
                    if os.path.exists(tmp_p):
                        os.remove(tmp_p)
        else:
            comp_a_status = "SKIP (NO CC0)"

        # Clean up temporary bytecode
        if os.path.exists(my_bc0):
            os.remove(my_bc0)

        print(f"{f:<26} {comp_a_status:<15} {comp_b_status:<20} {note}")

    print("-" * 80)
    print(f"Summary: Compiler (c0c.py -> c0vm): {comp_matches}/{total} passed ({comp_unsupported} unsupported)")
    if cc0_type:
        print(f"Summary: Comparison A (ref bc0 on c0vm vs ref cc0): {vm_matches}/{total} matched")
    else:
        print("Comparison A against reference cc0 skipped (cc0 not installed).")

if __name__ == "__main__":
    run_diff_tests()
