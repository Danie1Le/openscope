"""Tests for ci_jobs.py. The `changes` job of ci.yml runs them before it uses the map."""

import re
import subprocess
import tempfile
import unittest
from pathlib import Path

import ci_jobs
from ci_jobs import EVERY_JOB, jobs_for

CI_YML = Path(__file__).resolve().parents[1] / "workflows" / "ci.yml"
ENGINE_JOBS = {"build-test", "engine-pytest", "clang-tidy", "fuzz", "benchmark", "web-e2e"}


class JobsForTest(unittest.TestCase):
    def test_each_area_runs_the_jobs_that_read_it(self):
        cases = {
            "README.md": set(),
            "GLOSSARY.md": set(),
            "LICENSE": set(),
            "docs/benchmarks.md": set(),
            "docs/adr/0001-ui-speaks-scpi-over-websocket.md": set(),
            "docs/media/openscope.mp4": set(),
            "docs/scpi-reference.md": {"engine-pytest"},
            "web/src/App.tsx": {"web", "web-e2e"},
            "web/package-lock.json": {"web", "web-e2e"},
            "python/tests/unit/test_errors.py": {"engine-pytest", "format"},
            "python/requirements-dev.txt": {"engine-pytest", "format"},
            "src/openscope/fft.cpp": ENGINE_JOBS | {"format"},
            "src/CMakeLists.txt": ENGINE_JOBS | {"format"},
            "tests/fft_test.cpp": ENGINE_JOBS | {"format"},
            "tests/no_shell_or_filesystem.cmake": ENGINE_JOBS | {"format"},
            "CMakeLists.txt": ENGINE_JOBS,
            "CMakePresets.json": ENGINE_JOBS,
            "vcpkg.json": ENGINE_JOBS,
            "fuzz/scpi.dict": {"fuzz", "format"},
            "fuzz/corpus/session": {"fuzz", "format"},
            "bench/live_run.cpp": {"benchmark", "format"},
            "tools/coverage_gate.py": {"build-test"},
            "packaging/package.sh": set(),
            ".clang-tidy": {"clang-tidy"},
            ".clang-format": {"clang-tidy", "format"},
        }
        for path, jobs in cases.items():
            with self.subTest(path):
                self.assertEqual(jobs_for([path]), jobs)

    def test_several_files_run_the_jobs_of_all_of_them(self):
        self.assertEqual(
            jobs_for(["README.md", "web/index.html", "python/pyproject.toml"]),
            {"web", "web-e2e", "engine-pytest", "format"},
        )

    def test_a_cpp_file_in_another_area_is_still_format_checked(self):
        self.assertEqual(jobs_for(["web/a.cpp"]), {"web", "web-e2e", "format"})
        self.assertEqual(jobs_for(["docs/a.hpp"]), {"format"})

    def test_the_github_directory_and_files_of_no_area_run_everything(self):
        for path in [
            ".github/workflows/ci.yml",
            ".github/workflows/soak.yml",
            ".github/actions/setup-vcpkg/action.yml",
            ".github/pull_request_template.md",
            ".gitattributes",
            ".gitignore",
            "lib/new_area.cpp",
            "requirements.txt",
            "docs",
            "website/index.html",
            "src.txt",
            "README.md.bak",
            "Web/index.html",
            "sub/README.md",
        ]:
            with self.subTest(path):
                self.assertEqual(jobs_for([path]), EVERY_JOB)
                self.assertEqual(jobs_for(["README.md", path]), EVERY_JOB)

    def test_an_empty_list_runs_everything(self):
        self.assertEqual(jobs_for([]), EVERY_JOB)


class ChangedFilesTest(unittest.TestCase):
    """On real repositories, shaped as actions/checkout leaves a pull request's merge commit."""

    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        self.git("init", "--quiet", "--initial-branch=main")
        self.commit("README.md", "base\n" * 20)

    def git(self, *arguments):
        identity = ["-c", "user.name=test", "-c", "user.email=test@example.invalid"]
        return subprocess.run(
            ["git", *identity, *arguments], cwd=self.root, check=True, capture_output=True
        )

    def commit(self, path, text):
        (self.root / path).parent.mkdir(parents=True, exist_ok=True)
        (self.root / path).write_text(text)
        self.git("add", "--all")
        self.git("commit", "--quiet", "-m", "a commit")

    def merge(self):
        """Merges `topic` into main, which has moved on since `topic` was cut."""
        self.git("switch", "--quiet", "main")
        self.commit("src/only_on_main.cpp", "main\n")
        self.git("merge", "--quiet", "--no-ff", "-m", "merge", "topic")

    def test_lists_what_the_merge_changes_in_the_base_and_nothing_else(self):
        self.git("switch", "--quiet", "-c", "topic")
        self.commit("web/a b;$(x)é.ts", "topic\n")
        self.commit("docs/x.md", "topic\n")
        self.merge()
        self.assertEqual(
            sorted(ci_jobs.changed_files(self.root)), ["docs/x.md", "web/a b;$(x)é.ts"]
        )

    def test_a_moved_file_counts_in_both_places(self):
        self.git("switch", "--quiet", "-c", "topic")
        (self.root / "src").mkdir(exist_ok=True)
        self.git("mv", "README.md", "src/README.md")
        self.git("commit", "--quiet", "-m", "move")
        self.merge()
        self.assertEqual(sorted(ci_jobs.changed_files(self.root)), ["README.md", "src/README.md"])

    def test_a_commit_that_is_no_merge_gives_no_files(self):
        self.commit("docs/x.md", "text\n")
        self.assertEqual(ci_jobs.changed_files(self.root), [])

    def test_a_merge_whose_base_was_not_fetched_gives_no_files(self):
        self.git("switch", "--quiet", "-c", "topic")
        self.commit("docs/x.md", "topic\n")
        self.merge()
        shallow = self.root / "shallow"
        self.git("clone", "--quiet", "--depth=1", self.root.as_uri(), str(shallow))
        self.assertEqual(ci_jobs.changed_files(shallow), [])

    def test_no_repository_gives_no_files(self):
        with tempfile.TemporaryDirectory() as elsewhere:
            self.assertEqual(ci_jobs.changed_files(elsewhere), [])


class JobsToRunTest(unittest.TestCase):
    @staticmethod
    def jobs(event, base):
        return ci_jobs.jobs_to_run(event, base, files=lambda: ["README.md"])

    def test_a_pull_request_into_main_uses_the_map(self):
        self.assertEqual(self.jobs("pull_request", "main"), set())

    def test_a_pull_request_into_another_branch_runs_everything(self):
        for base in ["ci/lower-part", "main-2", "x/main", "Main", "", None]:
            with self.subTest(base):
                self.assertEqual(self.jobs("pull_request", base), EVERY_JOB)

    def test_every_other_event_runs_everything(self):
        for event in ["push", "workflow_dispatch", ""]:
            for base in ["main", "", None]:
                with self.subTest(event=event, base=base):
                    self.assertEqual(self.jobs(event, base), EVERY_JOB)


class GateTest(unittest.TestCase):
    PASSED = dict.fromkeys(EVERY_JOB | {"changes"}, "success")

    def problems(self, skip="[]", **results):
        results = self.PASSED | results
        needs = {job: {"result": r, "outputs": {}} for job, r in results.items() if r}
        if "changes" in needs and skip is not None:
            needs["changes"]["outputs"]["skip"] = skip
        return ci_jobs.gate_problems(needs)

    def test_passes_when_every_job_passed(self):
        self.assertEqual(self.problems(), [])

    def test_accepts_a_skipped_job_only_when_the_map_skips_it(self):
        self.assertEqual(self.problems(skip='["web"]', web="skipped"), [])
        self.assertEqual(len(self.problems(skip='["fuzz"]', web="skipped")), 1)
        self.assertEqual(len(self.problems(skip="[]", web="skipped")), 1)
        self.assertEqual(len(self.problems(skip=None, web="skipped")), 1)
        self.assertEqual(len(self.problems(skip="", web="skipped")), 1)

    def test_fails_on_a_failed_or_cancelled_job_even_when_the_map_skips_it(self):
        for result in ["failure", "cancelled", "something new"]:
            for skip in ["[]", '["web"]']:
                with self.subTest(result=result, skip=skip):
                    self.assertEqual(len(self.problems(skip=skip, web=result)), 1)

    def test_fails_when_changes_did_not_succeed(self):
        for result in ["failure", "cancelled", "skipped"]:
            with self.subTest(result):
                problems = self.problems(
                    skip=None, changes=result, web="skipped", fuzz="skipped", benchmark="skipped"
                )
                self.assertTrue(any(problem.startswith("changes") for problem in problems))

    def test_benchmarks_never_block(self):
        for result in ["failure", "cancelled", "skipped"]:
            with self.subTest(result):
                self.assertEqual(self.problems(benchmark=result), [])

    def test_fails_when_a_job_is_missing_from_needs(self):
        for job in ["changes", "web", "benchmark"]:
            with self.subTest(job):
                self.assertTrue(any(job in problem for problem in self.problems(**{job: None})))


class WorkflowTest(unittest.TestCase):
    """The map and ci.yml name the same jobs, and each one can be skipped by the map alone."""

    def test_the_map_knows_every_job(self):
        jobs = CI_YML.read_text("utf-8").partition("\njobs:\n")[2]
        ids = set(re.findall(r"^  ([^\s#][^:]*):", jobs, re.MULTILINE))  # Two-space keys.
        self.assertEqual(ids, EVERY_JOB | {"changes", "ci-gate"})

    def test_each_job_asks_the_map_about_itself(self):
        text = CI_YML.read_text("utf-8")
        for job in EVERY_JOB:
            with self.subTest(job):
                body = text.split(f"\n  {job}:\n")[1]
                condition = (
                    "    needs: changes\n    if: ${{ !contains(fromJSON("
                    f"needs.changes.outputs.skip || '[]'), '{job}') }}}}\n"
                )
                self.assertTrue(body.startswith(condition), body[:200])


if __name__ == "__main__":
    unittest.main()
