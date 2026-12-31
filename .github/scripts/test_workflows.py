"""Rules every workflow must keep. The `changes` job of ci.yml runs them with the other tests here."""

import re
import unittest
from pathlib import Path

WORKFLOWS = sorted((Path(__file__).resolve().parents[1] / "workflows").glob("*.y*ml"))


def split(workflow):
    """What `workflow` says before its jobs, and the text of each job by id."""
    top, _, rest = workflow.read_text("utf-8").partition("\njobs:\n")
    parts = re.split(r"^  ([\w-]+):\n", rest, flags=re.MULTILINE)  # Two-space keys.
    return top, dict(zip(parts[1::2], parts[2::2]))


class WritePermissionTest(unittest.TestCase):
    """npm and pip run code from outside this repository, which must never hold a token that can
    write. So a job with a write permission runs one known action: no script, checkout or cache."""

    def test_every_workflow_starts_from_read_only(self):
        for workflow in WORKFLOWS:
            with self.subTest(workflow.name):
                self.assertIn("\npermissions:\n  contents: read\n\n", split(workflow)[0] + "\n")

    def test_only_the_pages_deploy_job_can_write_and_it_only_deploys(self):
        writers = {
            f"{workflow.name} {job}": body
            for workflow in WORKFLOWS
            for job, body in split(workflow)[1].items()
            if re.search(r": *['\"]?write(-all)?\b", body)
        }
        self.assertEqual(set(writers), {"pages.yml deploy"})
        body = writers["pages.yml deploy"]
        self.assertNotRegex(body, r"\brun:")
        self.assertEqual(re.findall(r"\buses: ([^@\s]+)", body), ["actions/deploy-pages"])


if __name__ == "__main__":
    unittest.main()
