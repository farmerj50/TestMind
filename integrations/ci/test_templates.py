"""Validates the CI templates: they parse, take the key only from the secret store, enforce a gate,
publish JUnit even on failure, and the shell wrapper propagates the CLI's exit code."""
import os
import re
import shutil
import stat
import subprocess
import tempfile
import unittest

import yaml

HERE = os.path.dirname(os.path.abspath(__file__))
def read(f):
    with open(os.path.join(HERE, f), encoding="utf-8") as fh:
        return fh.read()
CLI_FLAGS = ("testmind run", "--gate", "--timeout", "--junit", "--json")


class TemplateTests(unittest.TestCase):
    def assert_common(self, text):
        for flag in CLI_FLAGS:
            self.assertIn(flag, text)
        self.assertIsNone(re.search(r"tm_[a-z0-9]{16}_[A-Za-z0-9_-]{20,}", text), "no literal API key")
        self.assertNotIn("--api-key", text, "the key never goes on the command line")

    def test_github_actions(self):
        t = read("github-actions.yml")
        doc = yaml.safe_load(t)
        steps = doc["jobs"]["qa"]["steps"]
        run_step = next(s for s in steps if "testmind run" in s.get("run", ""))
        self.assertEqual(run_step["env"]["TESTMIND_API_KEY"], "${{ secrets.TESTMIND_API_KEY }}")
        upload = next(s for s in steps if s.get("uses", "").startswith("actions/upload-artifact"))
        self.assertEqual(upload["if"], "always()")
        self.assertTrue(doc["concurrency"]["cancel-in-progress"])
        self.assertLessEqual(doc["jobs"]["qa"]["timeout-minutes"], 60)
        self.assert_common(t)

    def test_gitlab(self):
        t = read("gitlab-ci.yml")
        job = yaml.safe_load(t)["testmind-quality-gate"]
        self.assertEqual(job["artifacts"]["when"], "always")
        self.assertEqual(job["artifacts"]["reports"]["junit"], "reports/testmind-junit.xml")
        self.assertTrue(job["interruptible"])
        self.assertNotIn("TESTMIND_API_KEY", job.get("variables", {}), "key comes from masked CI/CD variables, not the file")
        self.assert_common(t)

    def test_azure(self):
        t = read("azure-pipelines.yml")
        steps = yaml.safe_load(t)["jobs"][0]["steps"]
        run_step = next(s for s in steps if "testmind run" in s.get("script", ""))
        self.assertEqual(run_step["env"]["TESTMIND_API_KEY"], "$(TESTMIND_API_KEY)")
        publish = next(s for s in steps if s.get("task") == "PublishTestResults@2")
        self.assertEqual(publish["condition"], "always()")
        self.assert_common(t)

    def test_jenkins(self):
        t = read("Jenkinsfile")
        self.assertIn("credentials('testmind-api-key')", t)
        self.assertRegex(t, r"post \{\s+always \{\s+junit")
        self.assertIn("timeout(time:", t)
        self.assert_common(t)


@unittest.skipUnless(shutil.which("bash"), "bash required")
class ShellWrapperTests(unittest.TestCase):
    def run_wrapper(self, stub_exit, env_extra):
        d = tempfile.mkdtemp()
        stub = os.path.join(d, "testmind")
        with open(stub, "w", newline="\n") as f:
            f.write(f'#!/usr/bin/env sh\necho "ARGS: $*" > "{d.replace(chr(92), "/")}/args.txt"\nexit {stub_exit}\n')
        os.chmod(stub, os.stat(stub).st_mode | stat.S_IEXEC)
        env = {**os.environ, "PATH": d + os.pathsep + os.environ["PATH"], **env_extra}
        script = os.path.join(HERE, "testmind-gate.sh").replace("\\", "/")
        p = subprocess.run(["bash", script], env=env, capture_output=True, text=True, timeout=60)
        args_file = os.path.join(d, "args.txt")
        args = ""
        if os.path.exists(args_file):
            with open(args_file) as fh:
                args = fh.read()
        shutil.rmtree(d, ignore_errors=True)
        return p, args

    BASE = {"TESTMIND_API_KEY": "tm_0123456789abcdef_" + "x" * 48, "TESTMIND_API_URL": "https://tm.example/v1", "TESTMIND_PROJECT_ID": "p1"}

    def test_exit_codes_propagate(self):
        for code in (0, 1, 3, 4, 6):
            p, _ = self.run_wrapper(code, self.BASE)
            self.assertEqual(p.returncode, code, p.stderr)

    def test_arguments_and_secret_handling(self):
        p, args = self.run_wrapper(0, {**self.BASE, "TESTMIND_SUITE_ID": "s9", "TESTMIND_GATE": "passRate>=90"})
        self.assertIn("--suite s9", args)
        self.assertIn("--gate passRate>=90", args)
        self.assertNotIn(self.BASE["TESTMIND_API_KEY"], args + p.stdout + p.stderr, "key never on argv or in output")
        _, no_suite = self.run_wrapper(0, self.BASE)
        self.assertNotIn("--suite", no_suite)
        env = {k: v for k, v in self.BASE.items() if k != "TESTMIND_API_KEY"}
        p, _ = self.run_wrapper(0, env)
        self.assertNotEqual(p.returncode, 0)
        self.assertIn("secret store", p.stderr)


if __name__ == "__main__":
    unittest.main()
