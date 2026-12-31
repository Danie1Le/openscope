"""What keeps other people's packages out of a published binary (release-build.yml). The `changes`
job of ci.yml runs these with the other tests here."""

import re
import unittest
from pathlib import Path

GITHUB = Path(__file__).resolve().parents[1]
WORKFLOW = (GITHUB / "workflows" / "release-build.yml").read_text("utf-8")
SETUP_VCPKG = (GITHUB / "actions" / "setup-vcpkg" / "action.yml").read_text("utf-8")


def job(name):
    """The text of the workflow's job `name`, without its comments."""
    body = re.split(r"^  [\w-]+:\n", WORKFLOW.split(f"\n  {name}:\n")[1], flags=re.MULTILINE)[0]
    return re.sub(r"(^| )#.*", "", body, flags=re.MULTILINE)


class ReleaseBuildTest(unittest.TestCase):
    def test_starts_by_hand_only_and_can_only_read(self):
        self.assertIn("\non:\n  workflow_dispatch:\n\npermissions:\n  contents: read\n\n", WORKFLOW)
        self.assertEqual(WORKFLOW.count("permissions:"), 1)

    def test_the_jobs_that_make_the_files_run_no_npm_or_pip_and_use_no_cache(self):
        for name in ["build", "release-files"]:
            with self.subTest(name):
                self.assertNotRegex(job(name), r"npm|npx|node|pip|python3? |actions/cache")
        self.assertIn("setup-vcpkg\n        with:\n          cache: false\n", job("build"))

    def test_setup_vcpkg_has_one_cache_and_the_input_turns_it_off(self):
        self.assertEqual(SETUP_VCPKG.count("actions/cache@"), 1)
        self.assertIn("      if: inputs.cache == 'true'\n      uses: actions/cache@", SETUP_VCPKG)


if __name__ == "__main__":
    unittest.main()
