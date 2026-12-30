#!/usr/bin/env python3
"""Which jobs of ci.yml a pull request needs, and whether their results allow a merge (#139).

    ci_jobs.py changes   the `changes` job: writes the jobs to skip to GITHUB_OUTPUT, as JSON
    ci_jobs.py gate      the `ci-gate` job: exits 1 when a result in NEEDS must block the merge

A wrong skip is worse than a wasted run, so whatever this file does not know runs every job.
"""

import json
import os
import re
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]

# Every job that configures CMake. Configuring reads src/ and tests/ whichever target is then built.
ENGINE_JOBS = {"build-test", "engine-pytest", "clang-tidy", "fuzz", "benchmark", "web-e2e"}

# What each path is read by: a directory (with its `/`) or one file. A file takes the jobs of every
# entry it matches, and a file that matches none runs every job, as all of .github/ does. When a job
# starts to read another area's files, add it to that area here.
MAP = {
    "README.md": set(),
    "GLOSSARY.md": set(),
    "CLAUDE.md": set(),
    "LICENSE": set(),
    "docs/": set(),
    "docs/scpi-reference.md": {"engine-pytest"},  # test_waveform.py runs its PyVISA example (#133).
    "web/": {"web", "web-e2e"},
    "python/": {"engine-pytest", "format"},  # format: ruff.
    "src/": ENGINE_JOBS | {"format"},
    "tests/": ENGINE_JOBS | {"format"},
    "CMakeLists.txt": ENGINE_JOBS,
    "CMakePresets.json": ENGINE_JOBS,
    "vcpkg.json": ENGINE_JOBS,
    "fuzz/": {"fuzz", "format"},  # Only the fuzz preset adds this directory.
    "bench/": {"benchmark", "format"},  # Only the benchmark preset adds this directory.
    "tools/": {"build-test"},  # The coverage gate and its tests.
    ".clang-tidy": {"clang-tidy"},
    ".clang-format": {"clang-tidy", "format"},  # .clang-tidy names it (FormatStyle: file).
}
EVERY_JOB = set().union(*MAP.values())

# Shared runners are too noisy to gate on: a failed benchmark shows on its own check only.
REPORTED_ONLY = {"benchmark"}


def jobs_for(paths):
    """The jobs that read any of `paths`; every job when there are none, or one is not in MAP."""
    jobs = set()
    for path in paths:
        areas = [
            needed
            for area, needed in MAP.items()
            if path == area or (area.endswith("/") and path.startswith(area))
        ]
        if not areas:
            return EVERY_JOB
        jobs.update(*areas)
        if path.endswith((".cpp", ".hpp")):
            jobs.add("format")  # clang-format checks these wherever they are.
    return jobs if paths else EVERY_JOB


def changed_files(root=ROOT):
    """What the checked-out merge commit changes in its first parent, the base branch. Empty when
    git cannot say, or HEAD is no such merge. A moved file is listed in both places."""

    def git(*arguments):
        return subprocess.run(["git", *arguments], cwd=root, check=True, capture_output=True).stdout

    try:
        if len(git("rev-list", "--parents", "--max-count=1", "HEAD").split()) != 3:
            return []
        diff = git("diff", "--name-only", "--no-renames", "-z", "HEAD^1", "HEAD")
    except (OSError, subprocess.CalledProcessError) as error:
        print(f"git failed: {error}")
        return []
    return [os.fsdecode(path) for path in diff.split(b"\0") if path]


def jobs_to_run(event, files=changed_files):
    """Pull requests use the map. Every other event runs every job: a push to main tests the
    combination of merged pull requests, and catches what a mistake in the map let through."""
    return jobs_for(files()) if event == "pull_request" else EVERY_JOB


def job_ids(workflow):
    """The ids of the jobs in a workflow's text: the keys indented by two spaces after `jobs:`."""
    return re.findall(r"^  ([^\s#][^:]*):", workflow.partition("\njobs:\n")[2], re.MULTILINE)


def gate_problems(needs, workflow):
    """Why the results in `needs` must block the merge, one line each; none when they allow it."""
    jobs = [job for job in job_ids(workflow) if job != "ci-gate"]
    problems = [f"{job}: not in the `needs` of ci-gate" for job in jobs if job not in needs]
    if not jobs:
        problems.append("found no jobs in ci.yml")
    skip = json.loads(needs.get("changes", {}).get("outputs", {}).get("skip") or "[]")
    for job, result in ((job, need["result"]) for job, need in needs.items()):
        if result == "success" or job in REPORTED_ONLY or (result == "skipped" and job in skip):
            continue
        reason = ", but the map runs it" if result == "skipped" else ""
        problems.append(f"{job}: {result}{reason}")
    return problems


def report(text):
    """Prints `text` and puts it on the run's page."""
    print(text)
    with open(os.environ["GITHUB_STEP_SUMMARY"], "a", encoding="utf-8") as summary:
        summary.write(text + "\n")


def main(command):
    if command == "changes":
        run = jobs_to_run(os.environ["GITHUB_EVENT_NAME"])
        skip = sorted(EVERY_JOB - run)
        report(f"Run: {', '.join(sorted(run)) or 'none'}\n\nSkip: {', '.join(skip) or 'none'}")
        with open(os.environ["GITHUB_OUTPUT"], "a", encoding="utf-8") as output:
            output.write(f"skip={json.dumps(skip)}\n")
    elif command == "gate":
        needs = json.loads(os.environ["NEEDS"])
        workflow = (ROOT / ".github/workflows/ci.yml").read_text("utf-8")
        problems = gate_problems(needs, workflow)
        report("\n".join(f"- {job}: {need['result']}" for job, need in needs.items()))
        verdict = "fail" if problems else "pass"
        report("\n".join([f"\nGate: {verdict}", *(f"- {problem}" for problem in problems)]))
        sys.exit(1 if problems else 0)
    else:
        sys.exit(f"unknown command: {command}")


if __name__ == "__main__":
    main(sys.argv[1])
