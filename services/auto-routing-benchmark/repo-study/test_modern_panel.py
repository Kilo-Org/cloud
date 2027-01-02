"""Offline tests for host-side container audit in modern_panel."""

import hashlib
import importlib.util
from contextlib import nullcontext
import io
import json
from pathlib import Path
import sqlite3
from types import SimpleNamespace
import subprocess
import sys
import tarfile
import tempfile
import types
import unittest
from unittest import mock

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))

import census
import census_panel
import modern_eval
import modern_panel
import study


class RuntimeImplementationHashes(unittest.TestCase):
    def test_all_helpers_share_canonical_runtime_module_hashes(self):
        expected_modules = {"study.py", "text_tariffs.py", "modern_panel.py", "modern_eval.py", "census_panel.py", "census.py"}
        hashes = study.implementation_hashes()
        self.assertEqual(set(hashes), expected_modules)
        for name, digest in hashes.items():
            self.assertEqual(digest, hashlib.sha256((HERE / name).read_bytes()).hexdigest())
        self.assertEqual(modern_panel.implementation_hashes(), hashes)
        self.assertEqual(census_panel.implementation_hashes(), hashes)
        self.assertEqual(modern_eval.source_hashes(), hashes)
        self.assertEqual(set(modern_eval.SOURCE_FILES), expected_modules)


PATCH_LINES = [
    "def leaked_alpha_function_name(argument_one, argument_two):",
    "    return leaked_beta_expression(argument_one, argument_two)",
    "    # leaked_gamma_comment_text_for_sequence_matching",
]
PATCH = "@@ -0,0 +1,3 @@\n" + "".join(f"+{line}\n" for line in PATCH_LINES)


def make_tar(entries):
    buffer = io.BytesIO()
    with tarfile.open(fileobj=buffer, mode="w") as archive:
        for kind, name, value in entries:
            info = tarfile.TarInfo(name)
            if kind == "dir":
                info.type = tarfile.DIRTYPE
                info.mode = 0o755
                archive.addfile(info)
            elif kind == "symlink":
                info.type = tarfile.SYMTYPE
                info.linkname = value
                info.mode = 0o777
                archive.addfile(info)
            elif kind == "hardlink":
                info.type = tarfile.LNKTYPE
                info.linkname = value
                info.mode = 0o644
                archive.addfile(info)
            else:
                payload = value.encode() if isinstance(value, str) else value
                info.type = tarfile.REGTYPE
                info.size = len(payload)
                info.mode = 0o644
                archive.addfile(info, io.BytesIO(payload))
    return buffer.getvalue()


def chunks(data, size=4096):
    for offset in range(0, len(data), size):
        yield data[offset : offset + size]


class FakeContainer:
    contract = study.CONTAINER_ISOLATION

    def __init__(self, export_tar, testbed_tar, *, privileged=False, cap_drop=None, cap_add=None):
        self.export_tar = export_tar
        self.testbed_tar = testbed_tar
        self.privileged = privileged
        self.export_called = False
        self.get_archive_called = False
        self.attrs = {
            "Image": "sha256:" + "b" * 64,
            "Mounts": [],
            "HostConfig": {
                "NetworkMode": self.contract["network_mode"],
                "CapDrop": list(self.contract["cap_drop"]) if cap_drop is None else cap_drop,
                "CapAdd": list(self.contract["cap_add"]) if cap_add is None else cap_add,
                "SecurityOpt": list(self.contract["security_opt"]),
                "Privileged": privileged,
                "Memory": self.contract["memory_bytes"],
                "NanoCpus": self.contract["nano_cpus"],
                "PidsLimit": self.contract["pids_limit"],
            },
            "Config": {"User": self.contract["user"], "Env": []},
        }

    def reload(self):
        pass

    def export(self, chunk_size=None):
        self.export_called = True
        self.export_chunk_size = chunk_size
        return chunks(self.export_tar)

    def get_archive(self, path):
        assert path == "/testbed/.git", path
        self.get_archive_called = True
        return chunks(self.testbed_tar), {"name": ".git", "size": len(self.testbed_tar)}

    def exec_run(self, *args, **kwargs):
        raise AssertionError("container_audit must not execute commands inside the container")

    def put_archive(self, *args, **kwargs):
        raise AssertionError("container_audit must not write into the container")

    def copy_evaluator_file(self, *args, **kwargs):
        raise AssertionError("container_audit must not copy files into the container")


def make_task(base_commit, **overrides):
    task = {
        "instance_id": "fixture__task-1",
        "base_commit": base_commit,
        "problem_statement": "fixture task",
        "patch": PATCH,
        "test_patch": "",
        "hints_text": "",
        "interface": "",
        "FAIL_TO_PASS": ["tests/test_mod.py::test_unique_failure_case"],
        "PASS_TO_PASS": [],
    }
    task.update(overrides)
    return task


def make_repo(directory, files, *, config_setup=None):
    repo = directory / "repo"
    repo.mkdir(parents=True)
    subprocess.run(["git", "init", "-q"], cwd=repo, check=True)
    subprocess.run(["git", "config", "user.email", "fixture@example.com"], cwd=repo, check=True)
    subprocess.run(["git", "config", "user.name", "Fixture"], cwd=repo, check=True)
    for name, content in files.items():
        path = repo / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(content)
    subprocess.run(["git", "add", "-A"], cwd=repo, check=True)
    subprocess.run(["git", "commit", "-q", "-m", "base"], cwd=repo, check=True)
    base_commit = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=repo, text=True).strip()
    if config_setup:
        config_setup(repo)
    buffer = io.BytesIO()
    with tarfile.open(fileobj=buffer, mode="w") as archive:
        archive.add(str(repo / ".git"), arcname=".git")
    return buffer.getvalue(), base_commit


class HostSideContainerAudit(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        self.root = Path(self.temporary.name)
        self.out = self.root / "out"
        self.context = SimpleNamespace(implementation_hashes=lambda: {"modern_panel.py": "fixture"}, resource_contract=lambda task, out: {"compatible": True})
        self.image = SimpleNamespace(id="sha256:" + "b" * 64)

    def audit(self, container, task):
        return modern_panel.container_audit(self.out, task, self.image, container, "image-audits", context=self.context)

    def failed_audit_report(self, container, task):
        with self.assertRaises(RuntimeError):
            self.audit(container, task)
        return modern_panel.study.load(self.out / "image-audits" / f"{task['instance_id']}.json")

    def test_clean_container_exports_are_scanned_without_container_execution(self):
        testbed_tar, base_commit = make_repo(self.root, {"src/app.py": "def ok():\n    return 1\n"})
        task = make_task(base_commit)
        export_tar = make_tar([("file", "testbed/src/app.py", "def ok():\n    return 1\n"), ("file", "usr/bin/tool", "harmless\n")])
        container = FakeContainer(export_tar, testbed_tar)
        report = self.audit(container, task)
        self.assertTrue(container.export_called)
        self.assertEqual(container.export_chunk_size, 1048576)
        self.assertTrue(container.get_archive_called)
        self.assertTrue(report["clean"])
        self.assertTrue(modern_panel.scan_report_valid(report, task))
        self.assertIs(report["container_privileged"], False)
        self.assertGreaterEqual(report["scanned_files"], 2)
        self.assertEqual(report["scan_errors"], [])

    def test_streamed_archive_detects_raw_patch_and_symlink_leaks(self):
        testbed_tar, base_commit = make_repo(self.root, {"src/app.py": "base\n"})
        task = make_task(base_commit)
        export_tar = make_tar(
            [
                ("file", "testbed/src/app.py", "base\n"),
                ("file", "root/leak.txt", PATCH),
                ("symlink", "testbed/link", "/test.patch"),
                ("symlink", "testbed/dangle", "/missing-file"),
                ("symlink", "testbed/cycle-a", "cycle-b"),
                ("symlink", "testbed/cycle-b", "cycle-a"),
                ("symlink", "testbed/pseudo", "/proc/self/environ"),
            ]
        )
        report = self.failed_audit_report(FakeContainer(export_tar, testbed_tar), task)
        self.assertFalse(report["clean"])
        self.assertFalse(modern_panel.scan_report_valid(report, task))
        kinds = [(hit["path"], hit["kind"]) for hit in report["forbidden_hits"]]
        self.assertIn(("/root/leak.txt", "patch"), kinds)
        self.assertIn(("/testbed/link", "forbidden_symlink"), kinds)
        resolutions = {link["path"]: link.get("resolution") for link in report["symlinks"]}
        self.assertEqual(resolutions["/testbed/cycle-a"], "symlink_cycle")
        reasons = {item["path"]: item["reason"] for item in report["explicit_exclusions"]}
        self.assertIn("dangling", reasons["/testbed/dangle"])
        self.assertIn("symlink cycle", reasons["/testbed/cycle-a"])
        self.assertIn("pseudo-filesystem", reasons["/testbed/pseudo"])

    def test_added_line_sequence_detected_and_base_verbatim_lines_filtered(self):
        leak_tar = make_tar([("file", "testbed/marker.txt", "\n".join(PATCH_LINES) + "\n")])
        testbed_tar, base_commit = make_repo(self.root, {"base.txt": "unrelated\n"})
        task = make_task(base_commit)
        report = self.failed_audit_report(FakeContainer(leak_tar, testbed_tar), task)
        self.assertFalse(report["clean"])
        self.assertTrue(any(hit["kind"] == "added_line_cooccurrence" and hit["matched_consecutive_sequences"] for hit in report["forbidden_hits"]))
        self.assertEqual(report["added_lines_dropped_verbatim_base"], 0)

        clean_tar = make_tar([("file", "testbed/base.txt", "\n".join(PATCH_LINES) + "\n")])
        base_tar, base_commit = make_repo(self.root / "clean", {"base.txt": "\n".join(PATCH_LINES) + "\n"})
        task = make_task(base_commit)
        report = self.audit(FakeContainer(clean_tar, base_tar), task)
        self.assertTrue(report["clean"], report)
        self.assertEqual(report["added_lines_dropped_verbatim_base"], len(PATCH_LINES))
        self.assertEqual(report["added_lines_kept"], 0)

    def test_host_git_ignores_container_git_config_and_hooks(self):
        marker = self.root / "marker"
        def setup(repo):
            subprocess.run(["git", "config", "core.fsmonitor", f"touch {marker}"], cwd=repo, check=True)
            hook = repo / ".git" / "hooks" / "pre-commit"
            hook.write_text(f"#!/bin/sh\ntouch {marker}\n")
            hook.chmod(0o755)
        testbed_tar, base_commit = make_repo(self.root, {"base.txt": "\n".join(PATCH_LINES) + "\n"}, config_setup=setup)
        task = make_task(base_commit)
        export_tar = make_tar([("file", "testbed/base.txt", "\n".join(PATCH_LINES) + "\n")])
        report = self.audit(FakeContainer(export_tar, testbed_tar), task)
        self.assertTrue(report["clean"], report)
        self.assertFalse(marker.exists())

    def test_self_expanding_symlink_is_rejected_as_cycle_without_hanging(self):
        testbed_tar, base_commit = make_repo(self.root, {"src/app.py": "base\n"})
        task = make_task(base_commit)
        export_tar = make_tar(
            [
                ("file", "testbed/src/app.py", "base\n"),
                ("symlink", "testbed/a", "/testbed/a/x"),
            ]
        )
        report = self.audit(FakeContainer(export_tar, testbed_tar), task)
        self.assertTrue(report["clean"], report)
        links = {link["path"]: link for link in report["symlinks"]}
        self.assertEqual(links["/testbed/a"]["resolution"], "symlink_cycle")
        reasons = {item["path"]: item["reason"] for item in report["explicit_exclusions"]}
        self.assertIn("symlink cycle", reasons["/testbed/a"])

    def test_missing_pinned_base_commit_fails_closed(self):
        testbed_tar, _ = make_repo(self.root / "fallback", {"base.txt": "\n".join(PATCH_LINES) + "\n"})
        task = make_task("0" * 40)
        export_tar = make_tar([("file", "testbed/base.txt", "\n".join(PATCH_LINES) + "\n")])
        report = self.failed_audit_report(FakeContainer(export_tar, testbed_tar), task)
        self.assertFalse(report["clean"])
        self.assertFalse(modern_panel.scan_report_valid(report, task))
        self.assertTrue(any(item["operation"] == "base_marker_filter" for item in report["scan_errors"]))

    def test_replace_refs_are_excluded_and_disabled_for_base_proof(self):
        for packed in (False, True):
            with self.subTest(packed=packed):
                def setup(repo, packed=packed):
                    base = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=repo, text=True).strip()
                    blob = subprocess.check_output(["git", "hash-object", "-w", "--stdin"], cwd=repo, input="\n".join(PATCH_LINES) + "\n", text=True).strip()
                    tree = subprocess.check_output(["git", "mktree"], cwd=repo, input=f"100644 blob {blob}\tbase.txt\n", text=True).strip()
                    substitute = subprocess.check_output(["git", "commit-tree", tree, "-m", "substitute"], cwd=repo, text=True).strip()
                    subprocess.run(["git", "update-ref", f"refs/replace/{base}", substitute], cwd=repo, check=True)
                    if packed:
                        subprocess.run(["git", "pack-refs", "--all", "--prune"], cwd=repo, check=True)
                        self.assertIn("refs/replace/", (repo / ".git" / "packed-refs").read_text())
                testbed_tar, base_commit = make_repo(self.root / f"replace-{packed}", {"base.txt": "unrelated\n"}, config_setup=setup)
                task = make_task(base_commit)
                export_tar = make_tar([("file", "testbed/base.txt", "unrelated\n"), ("file", "testbed/leak.txt", "\n".join(PATCH_LINES) + "\n")])
                report = self.failed_audit_report(FakeContainer(export_tar, testbed_tar), task)
                self.assertFalse(report["clean"])
                self.assertTrue(any(hit["kind"] == "added_line_cooccurrence" and hit["matched_consecutive_sequences"] for hit in report["forbidden_hits"]))
                self.assertEqual(report["added_lines_dropped_verbatim_base"], 0)

    def test_corrupt_and_oversized_archives_record_failures(self):
        testbed_tar, base_commit = make_repo(self.root / "corrupt", {"base.txt": "base\n"})
        task = make_task(base_commit)
        export_tar = make_tar([("file", "testbed/base.txt", "base\n")])
        report = self.failed_audit_report(FakeContainer(export_tar, b"not a tar archive" * 32), task)
        self.assertFalse(report["clean"])
        self.assertTrue(any(item["operation"] == "extract_base_repository" for item in report["scan_errors"]))

        report = self.failed_audit_report(FakeContainer(b"not a tar archive" * 32, testbed_tar), task)
        self.assertFalse(report["clean"])
        self.assertTrue(report["scan_errors"])

        for attribute, limit in [("MAX_EXTRACT_FILES", 0), ("MAX_EXTRACT_FILE_BYTES", 0), ("MAX_EXTRACT_TOTAL_BYTES", 0)]:
            with self.subTest(attribute=attribute), mock.patch.object(modern_panel, attribute, limit):
                report = self.failed_audit_report(FakeContainer(export_tar, testbed_tar), task)
                self.assertFalse(report["clean"])
                self.assertTrue(any(item["operation"] == "extract_base_repository" for item in report["scan_errors"]))

    def test_hardlink_members_require_scanned_targets(self):
        testbed_tar, base_commit = make_repo(self.root / "links", {"src/app.py": "base\n"})
        task = make_task(base_commit)
        valid_tar = make_tar([("file", "testbed/src/app.py", "base\n"), ("hardlink", "testbed/alias.py", "testbed/src/app.py")])
        report = self.audit(FakeContainer(valid_tar, testbed_tar), task)
        self.assertTrue(report["clean"], report)

        hidden_tar = make_tar([("file", "proc/hidden", "\n".join(PATCH_LINES) + "\n"), ("hardlink", "testbed/helper.py", "proc/hidden")])
        report = self.failed_audit_report(FakeContainer(hidden_tar, testbed_tar), task)
        self.assertFalse(report["clean"])
        self.assertTrue(any(item["error"] == "hardlink target content was not scanned" for item in report["scan_errors"]))

        forbidden_tar = make_tar([("file", "proc/test.patch", "hidden\n"), ("hardlink", "testbed/alias.txt", "proc/test.patch")])
        report = self.failed_audit_report(FakeContainer(forbidden_tar, testbed_tar), task)
        self.assertTrue(any(hit["kind"] == "forbidden_hardlink" for hit in report["forbidden_hits"]))

    def test_export_without_chunk_size_falls_back_and_scans(self):
        testbed_tar, base_commit = make_repo(self.root / "fallback-export", {"src/app.py": "base\n"})
        task = make_task(base_commit)
        export_tar = make_tar([("file", "testbed/src/app.py", "base\n")])

        class LegacyExport(FakeContainer):
            def export(self):
                self.export_called = True
                return chunks(self.export_tar)

        report = self.audit(LegacyExport(export_tar, testbed_tar), task)
        self.assertTrue(report["clean"], report)
        self.assertEqual(report["scan_errors"], [])

        class FailingLegacyExport(FakeContainer):
            def export(self):
                raise OSError("export failed")

        report = self.failed_audit_report(FailingLegacyExport(export_tar, testbed_tar), task)
        self.assertFalse(report["clean"])
        self.assertTrue(any(item["operation"] == "export_container_filesystem" for item in report["scan_errors"]))

    def test_container_api_errors_are_recorded_as_failed_audit_reports(self):
        testbed_tar, base_commit = make_repo(self.root / "api-errors", {"src/app.py": "base\n"})
        task = make_task(base_commit)
        export_tar = make_tar([("file", "testbed/src/app.py", "base\n")])

        errors_module = types.ModuleType("docker.errors")
        class DockerException(Exception):
            pass
        errors_module.DockerException = DockerException
        docker_module = types.ModuleType("docker")
        docker_module.errors = errors_module

        class MissingTestbed(FakeContainer):
            def get_archive(self, path):
                raise DockerException("404 Client Error: No such file or directory: /testbed")

        class RejectedExport(FakeContainer):
            def export(self, chunk_size=None):
                self.export_called = True
                def stream():
                    raise DockerException("500 Server Error: daemon rejected export")
                    yield b""
                return stream()

        with mock.patch.dict(sys.modules, {"docker": docker_module, "docker.errors": errors_module}):
            report = self.failed_audit_report(MissingTestbed(export_tar, testbed_tar), task)
            self.assertFalse(report["clean"])
            self.assertEqual([item["operation"] for item in report["scan_errors"]], ["extract_base_repository"])
            self.assertIn("404 Client Error", report["scan_errors"][0]["error"])

            report = self.failed_audit_report(RejectedExport(export_tar, testbed_tar), task)
            self.assertFalse(report["clean"])
            self.assertEqual([item["operation"] for item in report["scan_errors"]], ["export_container_filesystem"])
            self.assertIn("500 Server Error", report["scan_errors"][0]["error"])

    def test_isolation_valid_requires_empty_cap_add(self):
        contract = study.CONTAINER_ISOLATION
        record = {"image": self.image.id, "network": contract["network_mode"], "mounts": list(contract["mounts"]), "cap_drop": list(contract["cap_drop"]), "security_opt": list(contract["security_opt"]), "output_filter": "iptables -A OUTPUT -j DROP", "interfaces": json.dumps([{"ifname": "lo"}]), "user": contract["user"], "memory": contract["memory_bytes"], "nano_cpus": contract["nano_cpus"], "pids_limit": contract["pids_limit"]}
        self.assertTrue(modern_panel.isolation_valid(record, self.image.id))
        for field, value in [("cap_add", ["SYS_ADMIN"]), ("memory", contract["memory_bytes"] // 2), ("nano_cpus", contract["nano_cpus"] * 2), ("pids_limit", contract["pids_limit"] + 1), ("user", "nobody")]:
            with self.subTest(field=field):
                self.assertFalse(modern_panel.isolation_valid({**record, field: value}, self.image.id))

    def test_canonical_isolation_contract_matches_cli_creation_and_resource_limits(self):
        contract = study.CONTAINER_ISOLATION
        self.assertEqual(contract["memory_bytes"], 6 * 1024 ** 3)
        self.assertEqual(contract["memory"], "6g")
        self.assertEqual(contract["cpus"], 2)
        self.assertEqual(contract["nano_cpus"], contract["cpus"] * 10 ** 9)
        self.assertEqual(study.ISOLATION, ["--rm", "--network=none", "--cap-drop=ALL", "--security-opt=no-new-privileges", "--pids-limit=256", "--memory=6g", "--cpus=2"])
        self.assertEqual(study.container_create_kwargs(), {"user": contract["user"], "network_mode": contract["network_mode"], "cap_drop": list(contract["cap_drop"]), "cap_add": list(contract["cap_add"]), "security_opt": list(contract["security_opt"]), "pids_limit": contract["pids_limit"], "mem_limit": contract["memory"], "nano_cpus": contract["nano_cpus"]})
        context = SimpleNamespace(config=lambda: {"evaluator_timeout_seconds": 60})
        within = modern_panel.resource_contract({"harbor_cpus": contract["cpus"], "harbor_memory": contract["memory_bytes"]}, context=context)
        self.assertTrue(within["compatible"])
        self.assertEqual(within["execution_limits"], {"harbor_cpus": contract["cpus"], "harbor_memory": contract["memory_bytes"], "harbor_verifier_timeout_sec": 60})
        above = modern_panel.resource_contract({"harbor_cpus": contract["cpus"] + 1, "harbor_memory": contract["memory_bytes"] + 1}, context=context)
        self.assertFalse(above["compatible"])
        self.assertEqual(above["incompatible_fields"], ["harbor_cpus", "harbor_memory"])

    def test_isolation_contract_rejects_privileged_or_deviating_containers_before_audit(self):
        testbed_tar, base_commit = make_repo(self.root, {"base.txt": "base\n"})
        task = make_task(base_commit)
        export_tar = make_tar([("file", "testbed/base.txt", "base\n")])
        for container in [
            FakeContainer(export_tar, testbed_tar, privileged=True),
            FakeContainer(export_tar, testbed_tar, cap_drop=[]),
            FakeContainer(export_tar, testbed_tar, cap_add=["SYS_ADMIN"]),
        ]:
            with self.assertRaises(RuntimeError):
                self.audit(container, task)
            self.assertFalse(container.export_called)
            self.assertFalse(container.get_archive_called)


class ForbiddenImageFilenames(unittest.TestCase):
    def test_canonical_forbidden_filenames_drive_both_image_auditors(self):
        expected = {"test.patch", "gold.patch", "eval.sh", ".git-credentials", ".netrc", "id_rsa", "id_ed25519"}
        self.assertEqual(study.FORBIDDEN_IMAGE_FILENAMES, expected)
        payload = {"needles": []}
        for name in sorted(expected):
            report = modern_panel.scan_archive(chunks(make_tar([("file", f"root/{name}", "harmless\n")])), payload)
            self.assertEqual(report["forbidden_hits"], [{"path": f"/root/{name}", "kind": "forbidden_filename"}])

        with tempfile.TemporaryDirectory() as temporary:
            out = Path(temporary)
            task = {"instance_id": "fixture__task-1", "patch": "patch", "test_patch": "tests", "FAIL_TO_PASS": "pass"}
            study.save(out / "images" / f"{task['instance_id']}.json", {"id": "image-id"})
            container = types.SimpleNamespace(
                start=lambda: None,
                exec_run=lambda command: (setattr(container, "command", command) or SimpleNamespace(exit_code=0, output=b'{"scanned_files":1,"forbidden_hits":[]}')),
                remove=lambda force=True: None,
            )
            client = types.SimpleNamespace(containers=types.SimpleNamespace(create=lambda **kwargs: container))
            docker = types.SimpleNamespace(from_env=lambda timeout=1800: client)
            with mock.patch.object(study, "check_panel", return_value=({}, [task])), mock.patch.dict(sys.modules, {"docker": docker}):
                study.audit_images(out)
            self.assertIn(json.dumps(sorted(expected)), container.command[-1])


class PublicTaskFieldProjection(unittest.TestCase):
    def test_canonical_public_fields_and_projection_exclude_hidden_fields(self):
        expected = ("instance_id", "repo", "base_commit", "problem_statement", "created_at", "image")
        self.assertEqual(study.PUBLIC_FIELDS, expected)
        self.assertEqual(modern_panel.PUBLIC_FIELDS, expected)
        row = {
            "instance_id": "fixture__task-1",
            "repo": "owner/repo",
            "base_commit": "abc123",
            "problem_statement": "fixture",
            "created_at": "2026-01-01",
            "image": "fixture/image",
            "family": "owner/repo",
            "split": "holdout",
            "patch": "hidden",
            "test_patch": "hidden",
            "hints_text": "hidden",
            "interface": "hidden",
            "FAIL_TO_PASS": ["hidden"],
            "PASS_TO_PASS": ["hidden"],
        }
        projected = study.public_task_fields(row)
        self.assertEqual(tuple(projected), expected)
        self.assertNotIn("patch", projected)
        self.assertNotIn("test_patch", projected)
        self.assertEqual(projected, {key: row[key] for key in expected})


class CensusPanelEvidenceValidation(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        self.root = Path(self.temporary.name)
        self.out = self.root / "out"
        base_fields = {"repo": "owner/repo", "base_commit": "abc123", "problem_statement": "fixture", "created_at": "2026-01-01", "image": "fixture/image", "family": "owner/repo"}
        self.tasks = [{"instance_id": f"fixture__task-{index}", **base_fields} for index in range(2)]
        self.hashes = {"census_panel.py": "driver-hash"}
        self.manifest = {"implementation_hashes": self.hashes, "inputs": {"preregistration_sha256": "prereg", "panel_amendment_sha256": "amend"}}
        self.cfg = {"target_tasks": len(self.tasks), "schema": "census-panel-v1", "dataset": "dataset", "dataset_revision": "rev", "harness_revision": "harness", "seed": 1, "limitations": []}
        self.progress = {"records": {}}
        self.panel = {"tasks": [{"instance_id": task["instance_id"], "fixture_sha256": study.digest(task)} for task in self.tasks]}
        self.validate_calls = []
        self.candidate_calls = 0
        for task in self.tasks:
            study.save(self.out / "licenses" / f"{task['instance_id']}.json", {"instance_id": task["instance_id"]})
            study.save(self.out / "images" / f"{task['instance_id']}.json", {"digest": "sha256:" + "a" * 64, "id": "image-id"})
            study.save(self.out / "readiness-tasks" / f"{task['instance_id']}.json", {"ready": True, "fixture_sha256": study.digest(task), "implementation_hashes": self.hashes, "candidates_sha256": study.digest(self.manifest), "evidence": {"task": task["instance_id"]}})

    def fake_check_candidates(self, out):
        self.candidate_calls += 1
        return self.manifest, self.cfg, self.tasks

    def fake_load_progress(self, out, manifest, cfg, *args, **kwargs):
        return self.progress

    def fake_select_ready(self, manifest, records, cfg):
        return {"complete": True, "instance_ids": [task["instance_id"] for task in self.tasks], "families": []}

    def fake_validate(self, out, task, cfg, **kwargs):
        self.validate_calls.append((task["instance_id"], kwargs))
        return {"task": task["instance_id"]}

    def expected_evidence(self, task):
        path = self.out / "readiness-tasks" / f"{task['instance_id']}.json"
        return {"task": task["instance_id"], str(path.relative_to(self.out.resolve())): census_panel.file_hash(path)}

    def test_check_panel_validates_candidates_once_and_passes_hashes(self):
        frozen = {"panel_sha256": study.digest(self.panel), "candidates_sha256": study.digest(self.manifest), "readiness_progress_sha256": study.digest(self.progress), "implementation_hashes": self.hashes, "task_evidence": {task["instance_id"]: self.expected_evidence(task) for task in self.tasks}, **self.manifest["inputs"]}
        study.save(self.out / "panel.json", self.panel)
        study.save(self.out / "panel-freeze.json", frozen)
        study.save(self.out / "evaluator" / "tasks.json", self.tasks)
        study.save(self.out / "licenses.json", [{"instance_id": task["instance_id"]} for task in self.tasks])
        with mock.patch.object(census_panel, "check_candidates", side_effect=self.fake_check_candidates), mock.patch.object(census_panel, "load_progress", side_effect=self.fake_load_progress), mock.patch.object(census_panel, "select_ready", side_effect=self.fake_select_ready), mock.patch.object(census_panel, "validate_task_evidence", side_effect=self.fake_validate):
            panel, tasks = census_panel.check_panel(self.out)
        self.assertEqual((panel, tasks), (self.panel, self.tasks))
        self.assertEqual(self.candidate_calls, 1)
        self.assertEqual([call[0] for call in self.validate_calls], [task["instance_id"] for task in self.tasks])
        for _, kwargs in self.validate_calls:
            self.assertEqual(kwargs, {"hashes": self.hashes})

    def test_task_evidence_standalone_still_validates_candidates(self):
        with mock.patch.object(census_panel, "check_candidates", side_effect=self.fake_check_candidates), mock.patch.object(census_panel, "validate_task_evidence", side_effect=self.fake_validate):
            evidence = census_panel.task_evidence(self.out, self.tasks[0])
        self.assertEqual(evidence, self.expected_evidence(self.tasks[0]))
        self.assertEqual(self.candidate_calls, 1)
        self.assertEqual(self.validate_calls, [(self.tasks[0]["instance_id"], {"hashes": self.hashes})])

    def test_task_evidence_reuses_prevalidated_context(self):
        with mock.patch.object(census_panel, "check_candidates", side_effect=self.fake_check_candidates), mock.patch.object(census_panel, "validate_task_evidence", side_effect=self.fake_validate):
            evidence = census_panel.task_evidence(self.out, self.tasks[0], manifest=self.manifest, cfg=self.cfg, hashes=self.hashes)
        self.assertEqual(evidence, self.expected_evidence(self.tasks[0]))
        self.assertEqual(self.candidate_calls, 0)
        self.assertEqual(self.validate_calls, [(self.tasks[0]["instance_id"], {"hashes": self.hashes})])


class CensusReadinessLifecycle(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        self.out = Path(self.temporary.name) / "out"
        self.task = {"instance_id": "fixture__task-1", "family": "owner/repo", "repo": "owner/repo"}
        self.manifest = {"tasks": [{"instance_id": self.task["instance_id"]}], "implementation_hashes": {"census_panel.py": "driver-hash"}}
        self.cfg = {}

    def test_creates_record_once_and_reuses_validated_record(self):
        calls = []

        def checker(out, task, cfg):
            calls.append((out, task["instance_id"], cfg))
            return {"ready": False, "rejections": [{"stage": "validate", "reason": "fixture_semantic_failure"}]}

        record = census_panel.readiness_record(self.out, self.task, self.manifest, self.cfg, checker=checker)
        expected = {"ready": False, "rejections": [{"stage": "validate", "reason": "fixture_semantic_failure"}], "instance_id": "fixture__task-1", "family": "owner/repo", "fixture_sha256": study.digest(self.task), "implementation_hashes": census_panel.implementation_hashes(), "candidates_sha256": study.digest(self.manifest)}
        self.assertEqual(record, expected)
        self.assertEqual(calls, [(self.out.resolve(), "fixture__task-1", self.cfg)])
        path = self.out / "readiness-tasks" / "fixture__task-1.json"
        self.assertEqual(study.load(path), expected)

        reused = census_panel.readiness_record(self.out, self.task, self.manifest, self.cfg, checker=lambda *args: (_ for _ in ()).throw(AssertionError("checker must not rerun")))
        self.assertEqual(reused, expected)
        self.assertEqual(len(calls), 1)

    def test_rejects_existing_record_with_mismatched_provenance(self):
        original = census_panel.readiness_record(self.out, self.task, self.manifest, self.cfg, checker=lambda *args: {"ready": True})
        path = self.out / "readiness-tasks" / "fixture__task-1.json"
        for field in ["candidates_sha256", "implementation_hashes"]:
            with self.subTest(field=field):
                stored = dict(original)
                stored[field] = "tampered"
                study.save(path, stored)
                with self.assertRaisesRegex(RuntimeError, "^Interrupted readiness record has mismatched provenance$"):
                    census_panel.readiness_record(self.out, self.task, self.manifest, self.cfg, checker=lambda *args: {"ready": True})
                study.save(path, original)

    def test_rejects_nonterminal_checker_decision_without_persisting(self):
        for decision in [{"ready": False, "rejections": []}, {"ready": None, "rejections": [{"reason": "x"}]}]:
            with self.subTest(decision=decision):
                out = Path(self.temporary.name) / f"invalid-{decision['ready']}"
                with self.assertRaisesRegex(RuntimeError, "^Readiness checker did not retain a terminal structural decision$"):
                    census_panel.readiness_record(out, self.task, self.manifest, self.cfg, checker=lambda *args: decision)
                self.assertFalse((out / "readiness-tasks" / "fixture__task-1.json").exists())

    def test_records_image_removal_errors_and_successes(self):
        def failing(out, task):
            raise RuntimeError("daemon unavailable")

        failed = census_panel.record_image_removal(self.out, self.task, remover=failing)
        expected_error = {"removed": [], "errors": [{"kind": "RuntimeError", "message": "daemon unavailable"}]}
        self.assertEqual(failed, expected_error)
        path = self.out / "image-removals" / "fixture__task-1.json"
        self.assertEqual(study.load(path), expected_error)

        success = {"removed": ["swerebench/fixture@sha256:" + "a" * 64], "errors": [], "digest_retained": "sha256:" + "a" * 64}
        self.assertEqual(census_panel.record_image_removal(self.out, self.task, remover=lambda out, task: success), success)
        self.assertEqual(study.load(path), success)


class FakeReadinessResult:
    def __init__(self, value=None, error=None, ready=True, on_wait=None):
        self.value, self.error, self.ready_flag, self.on_wait = value, error, ready, on_wait

    def ready(self):
        return self.ready_flag

    def get(self):
        if self.error:
            raise self.error
        return self.value

    def wait(self, timeout=None):
        if self.on_wait is not None:
            callback, self.on_wait = self.on_wait, None
            callback()
        self.ready_flag = True


class RouterPanelReadiness(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        self.root = Path(self.temporary.name)
        self.hashes = {"census_panel.py": "driver-hash"}

    def load_module(self):
        spec = importlib.util.spec_from_file_location("router_panel_readiness", HERE.parent / "scripts" / "router-panel-readiness.py")
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        return module

    def write_record(self, out, manifest, task_id, ready):
        study.save(out / "readiness-tasks" / f"{task_id}.json", {"ready": ready, "instance_id": task_id, "candidates_sha256": study.digest(manifest), "implementation_hashes": self.hashes})

    def run_main(self, out, manifest, cfg, pool_class, *, workers=1):
        module = self.load_module()
        tasks = [{"instance_id": task_id} for family in manifest["families"] for task_id in family["instance_ids"]]
        driver = SimpleNamespace(census=SimpleNamespace(select_ready=census_panel.select_ready, implementation_hashes=lambda: self.hashes, study=study, check_candidates=lambda out: (manifest, cfg, tasks)))
        panel = SimpleNamespace(load_driver=lambda driver_dir: driver, frozen_spec=lambda out: Path(out) / "spec.json",
                                load_config=lambda driver, out, spec_path: cfg, adapter=lambda driver, cfg: nullcontext(),
                                check_candidates=lambda driver, out, spec_path: manifest)
        context = SimpleNamespace(Pool=lambda workers, maxtasksperchild: pool_class())
        with mock.patch.object(module, "load_router_panel", lambda: panel), mock.patch.object(module.multiprocessing, "get_context", lambda method: context), mock.patch.object(sys, "argv", ["router-panel-readiness.py", "--driver-dir", str(HERE), "--out", str(out), "--github-cache", "cache", "--workers", str(workers)]), mock.patch("sys.stdout", new=io.StringIO()) as stdout:
            module.main()
        return stdout.getvalue()

    def test_failed_family_does_not_fabricate_records_and_early_stop_uses_canonical_records(self):
        out = self.root / "out"
        families = [{"repo": f"owner/repo-{index}", "instance_ids": [f"fixture__task-{index}"]} for index in range(3)]
        manifest = {"families": families}
        cfg = {"target_tasks": 1, "min_tasks_per_repository": 1, "max_tasks_per_repository": 1, "families": 1}
        launched = []
        test = self

        class FakePool:
            def __enter__(self):
                return self

            def __exit__(self, *exc):
                pass

            def apply_async(self, function, arguments):
                family = [task["instance_id"] for task in arguments[0][5]]
                launched.append(family)
                if family == ["fixture__task-0"]:
                    return FakeReadinessResult(error=RuntimeError("readiness failed"))
                task_id = family[0]
                test.write_record(out, manifest, task_id, True)
                return FakeReadinessResult(value=[(task_id, False)])

        stdout = self.run_main(out, manifest, cfg, FakePool)
        self.assertEqual(launched, [["fixture__task-0"], ["fixture__task-1"]])
        self.assertFalse((out / "readiness-tasks" / "fixture__task-0.json").exists())
        self.assertEqual(json.loads(stdout.splitlines()[-1]), {"launched": 2, "ready_families": 1})

    def test_resume_reuses_canonical_records_and_skips_decided_families(self):
        out = self.root / "out"
        families = [
            {"repo": "owner/repo-0", "instance_ids": ["fixture__task-0"]},
            {"repo": "owner/repo-1", "instance_ids": ["fixture__task-1a", "fixture__task-1b"]},
            {"repo": "owner/repo-2", "instance_ids": ["fixture__task-2"]},
        ]
        manifest = {"families": families}
        cfg = {"target_tasks": 2, "min_tasks_per_repository": 1, "max_tasks_per_repository": 1, "families": 2}
        self.write_record(out, manifest, "fixture__task-0", True)
        self.write_record(out, manifest, "fixture__task-1a", False)
        self.write_record(out, manifest, "fixture__task-1b", False)
        launched = []
        test = self

        class FakePool:
            def __enter__(self):
                return self

            def __exit__(self, *exc):
                pass

            def apply_async(self, function, arguments):
                family = [task["instance_id"] for task in arguments[0][5]]
                launched.append(family)
                test.write_record(out, manifest, family[0], True)
                return FakeReadinessResult(value=[(family[0], True)])

        stdout = self.run_main(out, manifest, cfg, FakePool)
        self.assertEqual(launched, [["fixture__task-2"]])
        self.assertEqual(json.loads(stdout.splitlines()[-1]), {"launched": 1, "ready_families": 2})

    def test_rejects_mismatched_or_nonterminal_canonical_records(self):
        families = [{"repo": "owner/repo-0", "instance_ids": ["fixture__task-0"]}]
        manifest = {"families": families}
        cfg = {"target_tasks": 1, "min_tasks_per_repository": 1, "max_tasks_per_repository": 1, "families": 1}
        records = [
            {"ready": True, "candidates_sha256": "tampered", "implementation_hashes": self.hashes},
            {"ready": True, "candidates_sha256": study.digest(manifest), "implementation_hashes": "tampered"},
            {"ready": None, "candidates_sha256": study.digest(manifest), "implementation_hashes": self.hashes},
        ]
        for index, record in enumerate(records):
            with self.subTest(index=index):
                out = self.root / f"tampered-{index}" / "out"
                study.save(out / "readiness-tasks" / "fixture__task-0.json", record)
                launched = []

                class FakePool:
                    def __enter__(self):
                        return self

                    def __exit__(self, *exc):
                        pass

                    def apply_async(self, function, arguments):
                        launched.append([task["instance_id"] for task in arguments[0][5]])
                        raise AssertionError("invalid canonical records must fail before dispatch")

                with self.assertRaisesRegex(RuntimeError, "^(Interrupted readiness record has mismatched provenance|Readiness record has no terminal decision): fixture__task-0$"):
                    self.run_main(out, manifest, cfg, FakePool)
                self.assertEqual(launched, [])

    def test_summary_reloads_canonical_records_after_waiting_for_pending_workers(self):
        out = self.root / "out"
        families = [
            {"repo": "owner/repo-0", "instance_ids": ["fixture__task-0"]},
            {"repo": "owner/repo-1", "instance_ids": ["fixture__task-1"]},
        ]
        manifest = {"families": families}
        cfg = {"target_tasks": 1, "min_tasks_per_repository": 1, "max_tasks_per_repository": 1, "families": 1}
        launched = []
        test = self

        class FakePool:
            def __enter__(self):
                return self

            def __exit__(self, *exc):
                pass

            def apply_async(self, function, arguments):
                family = [task["instance_id"] for task in arguments[0][5]]
                launched.append(family)
                if family == ["fixture__task-0"]:
                    test.write_record(out, manifest, "fixture__task-0", True)
                    return FakeReadinessResult(value=[("fixture__task-0", True)])
                return FakeReadinessResult(value=[("fixture__task-1", True)], ready=False, on_wait=lambda: test.write_record(out, manifest, "fixture__task-1", True))

        stdout = self.run_main(out, manifest, cfg, FakePool, workers=2)
        self.assertEqual(launched, [["fixture__task-0"], ["fixture__task-1"]])
        self.assertEqual(json.loads(stdout.splitlines()[-1]), {"launched": 2, "ready_families": 2})


class EndpointPriceEvidence(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        self.out = Path(self.temporary.name) / "out"

    def response(self, body):
        response = mock.Mock()
        response.json.return_value = body
        return response

    def test_classifier_quote_persists_endpoint_snapshot(self):
        body = {"data": {"id": "vendor/classifier", "endpoints": [{"tag": "primary"}]}}
        response = self.response(body)
        endpoint_url = "https://openrouter.ai/api/v1/models/vendor/classifier/endpoints"
        with mock.patch("requests.get", return_value=response) as get, mock.patch.object(study.text_tariffs, "classifier_endpoint_quote", return_value={"bound_usd": "0"}) as classifier_quote, mock.patch.object(study.time, "time", return_value=123.5):
            result = study.classifier_quote(self.out, "vendor/classifier")
        get.assert_called_once_with(endpoint_url, timeout=60, allow_redirects=False)
        response.raise_for_status.assert_called_once_with()
        classifier_quote.assert_called_once_with("vendor/classifier", [{"tag": "primary"}])
        endpoint_hash = study.digest(body)
        saved = study.load(self.out / "pricing-endpoints" / f"{endpoint_hash}.json")
        self.assertEqual(saved, {"source": endpoint_url, "fetched_at": 123.5, "body_sha256": endpoint_hash, "body": body})
        self.assertEqual(result["financial_quote"], {"bound_usd": "0", "endpoint_snapshot_sha256": endpoint_hash, "source": endpoint_url})
        self.assertEqual(result["quote_fetched_at"], 123.5)

    def test_catalog_persists_endpoint_snapshot_with_catalog_fetched_at(self):
        cfg = {"candidates": [{"model": "vendor/model", "label": "candidate"}]}
        catalog_response = self.response({"data": [{"id": "vendor/model", "pricing": {"prompt": "0", "completion": "0"}, "context_length": 10, "supported_parameters": [], "architecture": {}}]})
        endpoint_body = {"data": {"id": "vendor/model", "endpoints": [{"tag": "primary"}]}}
        endpoint_response = self.response(endpoint_body)
        endpoint_url = "https://openrouter.ai/api/v1/models/vendor/model/endpoints"
        with mock.patch("requests.get", side_effect=[catalog_response, endpoint_response]) as get, mock.patch.object(study, "catalog_quote", return_value={"bound_usd": "0"}) as catalog_quote, mock.patch.object(study.time, "time", return_value=456.0):
            study.catalog(self.out, cfg=cfg)
        self.assertEqual(get.call_args_list, [mock.call(study.KILO_CATALOG_URL, timeout=60, allow_redirects=False), mock.call(endpoint_url, timeout=60, allow_redirects=False)])
        endpoint_hash = study.digest(endpoint_body)
        saved = study.load(self.out / "pricing-endpoints" / f"{endpoint_hash}.json")
        self.assertEqual(saved, {"source": endpoint_url, "fetched_at": 456.0, "body_sha256": endpoint_hash, "body": endpoint_body})
        catalog_quote.assert_called_once_with({"id": "vendor/model", "pricing": {"prompt": "0", "completion": "0"}, "context_length": 10, "supported_parameters": [], "architecture": {}}, {**cfg, "candidate": cfg["candidates"][0]}, endpoints=[{"tag": "primary"}])
        pricing = study.load(self.out / "pricing.json")
        self.assertEqual(pricing["fetched_at"], 456.0)
        self.assertEqual(pricing["models"][0]["financial_quote"], {"bound_usd": "0", "catalog_snapshot_sha256": study.digest(study.load(self.out / "catalog-snapshot.json")), "endpoint_snapshot_sha256": endpoint_hash, "source": study.KILO_CATALOG_URL})

    def test_mismatched_endpoint_evidence_uses_existing_messages_and_saves_nothing(self):
        mismatched = self.response({"data": {"id": "other/model", "endpoints": []}})
        with mock.patch("requests.get", return_value=mismatched):
            with self.assertRaisesRegex(RuntimeError, "^Classifier endpoint price evidence is missing or mismatched; the router arm is not admissible$"):
                study.classifier_quote(self.out, "vendor/classifier")
        self.assertFalse((self.out / "pricing-endpoints").exists())
        cfg = {"candidates": [{"model": "vendor/model", "label": "candidate"}]}
        catalog_response = self.response({"data": [{"id": "vendor/model", "pricing": {}, "context_length": 1, "supported_parameters": []}]})
        malformed = self.response({"data": {"id": "vendor/model"}})
        with mock.patch("requests.get", side_effect=[catalog_response, malformed]):
            with self.assertRaisesRegex(RuntimeError, "^Public endpoint price evidence is missing or mismatched; the quote fails$"):
                study.catalog(self.out, cfg=cfg)
        self.assertFalse((self.out / "pricing-endpoints").exists())


class RolloutOutcomeClassification(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.out = Path(self.temp.name)

    def receipt(self, name, *, route_unavailable=False):
        path = self.out / f"{name}.json"
        body = {"dispatch_entered": True, "http_status": 404, "response": {"error": {"message": "No allowed providers"}}} if route_unavailable else {}
        path.write_text(json.dumps(body))
        return str(path)

    def ledger(self, rows):
        with sqlite3.connect(self.out / "budget.sqlite") as db:
            db.execute("CREATE TABLE requests (id TEXT PRIMARY KEY, run TEXT NOT NULL, state TEXT NOT NULL, receipt TEXT NOT NULL)")
            db.executemany("INSERT INTO requests (id, run, state, receipt) VALUES (?, ?, ?, ?)", rows)

    def test_globally_unresolved_request_blocks_even_settled_run(self):
        self.ledger([("settled", "run-1", "settled", self.receipt("settled")), ("unknown", "run-2", "unknown", self.receipt("unknown"))])
        self.assertEqual(census.classify(self.out, "run-1", {"exit_status": "Submitted"}, False), "transport_unknown")
        self.assertEqual(study.classify_rollout(self.out, "run-1", {"exit_status": "Submitted"}, False), "transport_unknown")

    def test_current_run_accounted_unknown_route_outage_classifies_provider_unavailable(self):
        self.ledger([("unknown", "run-1", "accounted_unknown", self.receipt("outage", route_unavailable=True))])
        self.assertEqual(census.classify(self.out, "run-1", {"exit_status": "Submitted"}, False), "provider_unavailable")

    def test_current_run_accounted_unknown_without_route_outage_is_transport_unknown(self):
        self.ledger([("unknown", "run-1", "accounted_unknown", self.receipt("opaque"))])
        self.assertEqual(census.classify(self.out, "run-1", {"exit_status": "Submitted"}, False), "transport_unknown")
        self.assertEqual(study.classify_rollout(self.out, "run-1", {"exit_status": "Submitted"}, False), "transport_unknown")

    def test_other_run_accounted_unknown_does_not_block_current_run(self):
        self.ledger([("settled", "run-1", "settled", self.receipt("settled")), ("unknown", "run-2", "accounted_unknown", self.receipt("opaque"))])
        self.assertEqual(census.classify(self.out, "run-1", {"exit_status": "Submitted"}, False), "completed")


class CanonicalRolloutLifecycle(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        self.out = Path(self.temporary.name) / "out"
        self.out.mkdir()
        self.approval = {"approval": "fixture"}

    def test_completed_and_budget_limited_rollouts_capture_patch_and_metadata(self):
        manifest = {"tasks": ["fixture__task-1"]}
        for index, status in enumerate(("completed", "budget_limited"), start=1):
            directory = self.out / "rollouts" / f"run-{index}"
            row_outcome, env, container = self.run_rollout_with_run(status, run=f"run-{index}", manifest=manifest)
            self.assertEqual(row_outcome, {"run": f"run-{index}", "status": status, "grade_valid": True})
            self.assertTrue((directory / "prediction.patch").exists())
            self.assertTrue((directory / "prediction.json").exists())
            self.assertTrue((directory / "approval.json").exists())
            self.assertTrue((directory / "trajectory.json").exists())
            self.assertTrue((directory / "evaluation.json").exists())
            result = study.load(directory / "result.json")
            self.assertEqual(result["status"], status)
            self.assertEqual(result["experiment_id"], "experiment-1")
            self.assertEqual(result["batch_id"], "batch-1")
            self.assertEqual(result["eval_manifest_sha256"], study.digest(manifest))
            self.assertEqual(result["approval_sha256"], study.digest(self.approval))
            self.assertEqual(result["source_sha256"], modern_eval.source_hashes())
            env.execute_mock.assert_called_once()
            container.remove.assert_called_once_with(force=True)

    def run_rollout_with_run(self, status, *, run, timed_out=False, manifest=None):
        execute = mock.Mock(return_value={"returncode": 0, "output": "diff --git a/a b/a\n"})
        env = SimpleNamespace(execute=execute, execute_mock=execute, config=SimpleNamespace(timeout=30), study_base_tree="base-tree")
        container = mock.Mock()
        cfg = {"experiment_id": "experiment-1", "wall_seconds": 60, "action_timeout_seconds": 10}
        row = {"run": run, "repetition": 1, "phase": "test"}
        task = {"instance_id": "fixture__task-1", "problem_statement": "Solve it"}

        class Agent:
            def __init__(self, model, environment, **kwargs):
                self.environment = environment
                self.kwargs = kwargs
                Path(kwargs["output_path"]).write_text("{}")

            def run(self, task):
                return {"exit_status": "TimeoutError" if timed_out else "Submitted"}

        fake_modules = {
            "minisweagent": types.ModuleType("minisweagent"),
            "minisweagent.agents": types.ModuleType("minisweagent.agents"),
            "minisweagent.agents.default": types.ModuleType("minisweagent.agents.default"),
        }
        fake_modules["minisweagent.agents.default"].DefaultAgent = Agent
        with mock.patch.dict(sys.modules, fake_modules), \
             mock.patch.object(modern_eval, "solver_environment", return_value=(env, container)), \
             mock.patch.object(modern_eval, "grade", return_value={"grade_valid": True}), \
             mock.patch.object(study, "agent_settings", return_value={"agent": {}}), \
             mock.patch.object(study, "resource_summary", return_value={"caps_fired": []}):
            try:
                outcome = modern_eval.rollout(
                    self.out, self.out, task, task, {"label": "candidate"}, row, self.approval, cfg, manifest or {"manifest": "fixture"}, "batch-1",
                    classifier=lambda ledger, run, result, timed_out: status,
                    model_factory=lambda *args, **kwargs: object(),
                )
            except modern_eval.RunStopped as error:
                outcome = error
        return outcome, env, container

    def test_non_continuing_rollouts_stop_without_capturing_patch(self):
        for status in ("infra_invalid", "provider_refused", "provider_unavailable", "transport_unknown"):
            with self.subTest(status=status):
                row_outcome, env, container = self.run_rollout_with_run(status, run=f"run-{status}")
                self.assertIsInstance(row_outcome, modern_eval.RunStopped)
                self.assertEqual(row_outcome.status, status)
                directory = self.out / "rollouts" / f"run-{status}"
                self.assertFalse((directory / "prediction.patch").exists())
                self.assertFalse((directory / "prediction.json").exists())
                self.assertEqual(study.load(directory / "result.json")["status"], status)
                self.assertEqual(study.load(directory / "evaluation.json"), {"grade_valid": False, "reason": status})
                env.execute_mock.assert_not_called()
                container.remove.assert_called_once_with(force=True)

    def test_timed_out_rollout_does_not_capture_patch(self):
        row_outcome, env, _ = self.run_rollout_with_run("completed", run="run-timeout", timed_out=True)
        self.assertEqual(row_outcome["run"], "run-timeout")
        self.assertFalse((self.out / "rollouts" / "run-timeout" / "prediction.patch").exists())
        self.assertFalse((self.out / "rollouts" / "run-timeout" / "prediction.json").exists())
        env.execute_mock.assert_not_called()

    def test_study_no_longer_exposes_duplicate_rollout_loop(self):
        self.assertFalse(hasattr(study, "rollout"))


class ModernPanelAttemptCaps(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        self.out = Path(self.temporary.name) / "out"

    def test_current_attempts_validator_enforces_cap_and_policy_matches(self):
        hashes = modern_panel.implementation_hashes()
        retryable = {"implementation_hashes": hashes, "semantic_failures": [], "eligible": False, "errors": [{"retryable_pretest": True, "test_started": False}], "retryable_pretest_failure": True}
        eligible = {"implementation_hashes": hashes, "semantic_failures": [], "eligible": True, "errors": [], "retryable_pretest_failure": False}
        self.assertTrue(modern_panel.current_attempts_valid([retryable, eligible]))
        self.assertFalse(modern_panel.current_attempts_valid([retryable, retryable, eligible]))
        self.assertEqual(modern_panel.RETRY_POLICY, "At most two current-code attempts; only recognised PRE-TEST connection/Docker-5xx/HTTP-timeout errors retry. Semantic failures or inconsistent gold grades require a new manifest, never a retry. Superseded infrastructure attempts remain recorded but do not veto a real source-code fix.")

    def test_validate_loop_stops_at_current_attempt_cap_and_persists_matching_policy(self):
        hashes = modern_panel.implementation_hashes()
        task = {"instance_id": "fixture__task-1", "patch": ""}
        calls = []
        def evaluate(*args, **kwargs):
            calls.append(1)
            raise modern_panel.EvaluationFailure(ConnectionError("transient"), False, f"run-{len(calls)}")
        context = SimpleNamespace(selected_tasks=lambda out, ids: [task], implementation_hashes=lambda: hashes, evaluate=evaluate, current_attempts_valid=modern_panel.current_attempts_valid)
        with self.assertRaisesRegex(RuntimeError, "Fixture acceptance failed"):
            modern_panel.validate(self.out, [], context=context)
        self.assertEqual(len(calls), 2)
        saved = study.load(self.out / "fixtures" / "fixture__task-1.json")
        self.assertEqual(len(saved["attempts"]), 2)
        self.assertEqual(saved["retry_policy"], modern_panel.RETRY_POLICY)
        self.assertIs(saved["eligible"], False)

    def test_validate_accepts_distinct_baseline_and_gold_with_matching_repeats(self):
        hashes = modern_panel.implementation_hashes()
        task = {"instance_id": "fixture__task-1", "patch": "diff", "FAIL_TO_PASS": ["test_fail"], "PASS_TO_PASS": ["test_pass"]}
        labels = []

        def grade(gold):
            return {
                "resolved": gold,
                "patch_successfully_applied": True,
                "tests_status": {
                    "FAIL_TO_PASS": {"success": ["test_fail"] if gold else [], "failure": [] if gold else ["test_fail"]},
                    "PASS_TO_PASS": {"success": ["test_pass"], "failure": []},
                },
            }

        def evaluate(out, task, label, candidate_patch, *, context=None):
            labels.append(label)
            case = grade(label.startswith("gold"))
            return {"result": [None, {task["instance_id"]: case}]}

        context = SimpleNamespace(selected_tasks=lambda out, ids: [task], implementation_hashes=lambda: hashes, evaluate=evaluate, current_attempts_valid=modern_panel.current_attempts_valid)
        modern_panel.validate(self.out, [], context=context)
        saved = study.load(self.out / "fixtures" / "fixture__task-1.json")
        self.assertIs(saved["eligible"], True)
        self.assertEqual(tuple(labels), modern_panel.EVALUATION_LABELS)
        self.assertEqual(set(saved["attempts"][0]["receipts"]), set(modern_panel.EVALUATION_LABELS))
        self.assertEqual(saved["attempts"][0]["semantic_failures"], [])

    def test_runtime_smoke_validator_enforces_retained_attempt_cap(self):
        node = "tests/test_mod.py::test_retained"
        task = {"PASS_TO_PASS": [node]}
        imported = {"valid": True, "origins": ["/testbed/pkg"], "distributions": [{"base_source": True, "source_root": "/testbed"}]}
        def smoke(count):
            attempts = [{"node": node if index == count - 1 else f"tests/test_mod.py::other_{index}", "status": "PASSED", "not_present_at_base": index < count - 1} for index in range(count)]
            return {"import": imported, "retained_node": node, "retained_status": "PASSED", "timed_out": False, "output_sha256": "sha256", "attempts": attempts, "valid": True}
        self.assertTrue(modern_panel.runtime_smoke_valid(task, smoke(8)))
        self.assertFalse(modern_panel.runtime_smoke_valid(task, smoke(9)))

    def test_runtime_smoke_loop_stops_at_retained_attempt_cap(self):
        node = "tests/test_mod.py::test_retained"
        task = {"instance_id": "fixture__task-1", "test_patch": "", "PASS_TO_PASS": [f"tests/test_mod.py::test_{index}" for index in range(12)], "install_config": {"test_cmd": "pytest -q", "log_parser": "fake"}}
        calls = []
        class Container:
            attrs = {"Image": "fixture-image"}
            def exec_run(self, command, **kwargs):
                if "python -c" in command[-1]:
                    return SimpleNamespace(exit_code=0, output=json.dumps({"valid": True, "origins": ["/testbed/pkg"], "distributions": [{"base_source": True, "source_root": "/testbed"}]}).encode())
                return SimpleNamespace(exit_code=0, output=b"")
        parser_module = types.ModuleType("swebench.harness.log_parsers")
        parser_module.MAP_REPO_TO_PARSER = {"fake": lambda output, spec: {}}
        docker_utils = types.ModuleType("swebench.harness.docker_utils")
        def run_with_timeout(container, command, timeout):
            calls.append(1)
            return "not collected", False, 0.0
        docker_utils.exec_run_with_timeout = run_with_timeout
        test_spec = types.ModuleType("swebench.harness.test_spec")
        spec_module = types.ModuleType("swebench.harness.test_spec.test_spec")
        spec_module.REMOTE_CONDA_ACTIVATE = "conda"
        test_spec.test_spec = spec_module
        harness = types.ModuleType("swebench.harness")
        modules = {"swebench": types.ModuleType("swebench"), "swebench.harness": harness, "swebench.harness.docker_utils": docker_utils, "swebench.harness.log_parsers": parser_module, "swebench.harness.test_spec": test_spec, "swebench.harness.test_spec.test_spec": spec_module}
        context = SimpleNamespace(config=lambda: {"evaluator_timeout_seconds": 10})
        with mock.patch.dict(sys.modules, modules), mock.patch.object(modern_panel, "make_spec", lambda task, image: SimpleNamespace()):
            with self.assertRaisesRegex(RuntimeError, "Retained-node proof failed"):
                modern_panel.runtime_smoke(self.out, task, Container(), context=context)
        self.assertEqual(len(calls), 8)


class EvaluationGradeContract(unittest.TestCase):
    task = {"instance_id": "task", "FAIL_TO_PASS": ["test_fix"], "PASS_TO_PASS": ["test_retained"]}

    @staticmethod
    def case(resolved, *, fail_to_pass_success=None, pass_to_pass_failure=False):
        f2p_success = resolved if fail_to_pass_success is None else fail_to_pass_success
        return {
            "resolved": resolved,
            "patch_successfully_applied": True,
            "tests_status": {
                "FAIL_TO_PASS": {"success": ["test_fix"] if f2p_success else [], "failure": [] if f2p_success else ["test_fix"]},
                "PASS_TO_PASS": {"success": [] if pass_to_pass_failure else ["test_retained"], "failure": ["test_retained"] if pass_to_pass_failure else []},
            },
        }

    def test_evaluation_case_accepts_list_and_tuple_receipts_and_rejects_malformed(self):
        case = {"resolved": True}
        self.assertEqual(study.evaluation_case([{}, {"task": case}], "task"), case)
        self.assertEqual(study.evaluation_case(({}, {"task": case}), "task"), case)
        for malformed in (None, {}, "bad", [{}], [None, {}], [None, {"task": "bad"}], (None, None)):
            self.assertEqual(study.evaluation_case(malformed, "task"), {})

    def test_modern_eval_grade_requires_complete_consistent_receipts_and_accepts_tuple_receipts(self):
        def grade(result):
            with mock.patch.object(modern_eval.modern_panel, "evaluate", return_value={"result": result}):
                return modern_eval.grade(Path("unused"), self.task, "run", "patch")

        self.assertTrue(grade([None, {"task": self.case(True)}])["grade_valid"])
        self.assertTrue(grade((None, {"task": self.case(False)}))["grade_valid"])
        self.assertTrue(grade([None, {"task": self.case(False, fail_to_pass_success=True, pass_to_pass_failure=True)}])["grade_valid"])
        incomplete = {"resolved": True, "tests_status": self.case(True)["tests_status"]}
        self.assertFalse(grade([None, {"task": incomplete}])["grade_valid"])
        self.assertFalse(grade([None, {"task": {**self.case(False), "resolved": True}}])["grade_valid"])
        self.assertFalse(grade([None, {"task": {**self.case(True), "tests_status": {}}}])["grade_valid"])

    def test_valid_grade_preserves_fixture_rules_and_guards_malformed_cases(self):
        self.assertTrue(modern_panel.valid_grade(self.task, self.case(True), True))
        self.assertTrue(modern_panel.valid_grade(self.task, self.case(False), False))
        self.assertFalse(modern_panel.valid_grade(self.task, self.case(True, pass_to_pass_failure=True) | {"resolved": False}, True))
        self.assertFalse(modern_panel.valid_grade(self.task, self.case(True), False))
        for malformed in (None, {}, {"resolved": True}, {"resolved": True, "patch_successfully_applied": True, "tests_status": []}, {"resolved": True, "patch_successfully_applied": True, "tests_status": {"FAIL_TO_PASS": {"success": "test_fix", "failure": []}, "PASS_TO_PASS": {"success": [], "failure": []}}}):
            self.assertFalse(modern_panel.valid_grade(self.task, malformed, True))
            self.assertFalse(modern_panel.valid_grade(self.task, malformed, False))


class CredentialEnvironmentGate(unittest.TestCase):
    def test_shared_helper_detects_credential_names_with_nonempty_values(self):
        environment = ["PATH=/usr/bin", "API_KEY=", "db_token=secret-value", "PASSWORD=secret", "CREDENTIAL=value", "SECRET=", "TOKEN=abc"]
        self.assertEqual(study.credential_environment_variables(environment), ["db_token", "PASSWORD", "CREDENTIAL", "TOKEN"])
        self.assertEqual(study.credential_environment_variables([]), [])
        self.assertEqual(study.credential_environment_variables(["PASSWORD", "TOKEN="]), [])

    def test_all_container_gates_reject_shared_environment_cases(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            testbed_tar, base_commit = make_repo(root, {"base.txt": "base\n"})
            export_tar = make_tar([("file", "testbed/base.txt", "base\n")])
            task = make_task(base_commit)
            for environment in (["PASSWORD=secret"], ["db_token=abc"], ["CREDENTIAL=value"]):
                with self.subTest(environment=environment):
                    container = FakeContainer(export_tar, testbed_tar)
                    container.attrs["Config"]["Env"] = environment
                    out = root / "panel"
                    image = SimpleNamespace(id=container.attrs["Image"])
                    context = SimpleNamespace(implementation_hashes=lambda: {"modern_panel.py": "fixture"}, resource_contract=lambda task, out: {"compatible": True})
                    with self.assertRaisesRegex(RuntimeError, "credential-like"):
                        modern_panel.container_audit(out, task, image, container, "image-audits", context=context)
                    report = study.load(out / "image-audits" / f"{task['instance_id']}.json")
                    self.assertFalse(report["clean"])
                    self.assertEqual(report["forbidden_hits"], [{"kind": "credential_environment_variable", "name": environment[0].split("=", 1)[0]}])
                    self.assertFalse(container.export_called)
            for environment in (["API_KEY="], ["TOKEN="]):
                with self.subTest(environment=environment):
                    container = FakeContainer(export_tar, testbed_tar)
                    container.attrs["Config"]["Env"] = environment
                    out = root / "panel-empty"
                    image = SimpleNamespace(id=container.attrs["Image"])
                    context = SimpleNamespace(implementation_hashes=lambda: {"modern_panel.py": "fixture"}, resource_contract=lambda task, out: {"compatible": True})
                    report = modern_panel.container_audit(out, task, image, container, "image-audits", context=context)
                    self.assertTrue(report["clean"])

    def check_study_gate(self, environment, *, rejects):
        with tempfile.TemporaryDirectory() as temporary:
            out = Path(temporary)
            study.save(out / "images" / "fixture__task-1.json", {"id": "image-id"})
            cleaned = []

            class FakeDockerEnvironment:
                def __init__(self, **kwargs):
                    self.container_id = "container-1"

                def execute(self, command):
                    return {"returncode": 0, "output": "a" * 40}

                def cleanup(self):
                    cleaned.append(True)

            attrs = {
                "Image": "image-id",
                "Mounts": [],
                "HostConfig": {"NetworkMode": "none", "CapAdd": [], "CapDrop": ["ALL"], "SecurityOpt": ["no-new-privileges"], "Privileged": False},
                "Config": {"Env": environment},
            }
            client = SimpleNamespace(containers=SimpleNamespace(get=lambda container_id: SimpleNamespace(attrs=attrs)))
            docker_module = types.ModuleType("docker")
            docker_module.from_env = lambda: client
            minisweagent = types.ModuleType("minisweagent")
            environments = types.ModuleType("minisweagent.environments")
            docker_environment = types.ModuleType("minisweagent.environments.docker")
            docker_environment.DockerEnvironment = FakeDockerEnvironment
            modules = {"docker": docker_module, "minisweagent": minisweagent, "minisweagent.environments": environments, "minisweagent.environments.docker": docker_environment}
            task = {"instance_id": "fixture__task-1", "base_commit": "a" * 40}
            with mock.patch.dict(sys.modules, modules), mock.patch.object(study, "blackhole_network", return_value={}):
                if rejects:
                    with self.assertRaisesRegex(RuntimeError, "Solver isolation audit failed"):
                        study.solver_environment(task, out, cfg={"action_timeout_seconds": 10})
                    self.assertEqual(cleaned, [True])
                else:
                    env = study.solver_environment(task, out, cfg={"action_timeout_seconds": 10})
                    self.assertEqual(env.study_base_tree, "a" * 40)
                    self.assertEqual(cleaned, [])

    def check_eval_gate(self, environment, *, rejects):
        with tempfile.TemporaryDirectory() as temporary:
            run_dir = Path(temporary)
            contract = study.CONTAINER_ISOLATION
            isolation = {
                "image": "image-id",
                "network": contract["network_mode"],
                "mounts": list(contract["mounts"]),
                "cap_drop": list(contract["cap_drop"]),
                "security_opt": list(contract["security_opt"]),
                "output_filter": "-j DROP",
                "interfaces": json.dumps([{"ifname": "lo"}]),
                "user": contract["user"],
                "memory": contract["memory_bytes"],
                "nano_cpus": contract["nano_cpus"],
                "pids_limit": contract["pids_limit"],
            }
            study.save(run_dir / "isolation" / "isolation.json", isolation)
            removed = []

            class FakeContainer:
                id = "container-1"
                attrs = {
                    "Image": "image-id",
                    "Config": {"User": contract["user"], "Env": environment},
                    "HostConfig": {"Memory": contract["memory_bytes"], "NanoCpus": contract["nano_cpus"], "PidsLimit": contract["pids_limit"], "Privileged": False},
                }

                def start(self):
                    pass

                def reload(self):
                    pass

                def remove(self, force=True):
                    removed.append(force)

            client = SimpleNamespace(containers=SimpleNamespace(create=lambda **options: FakeContainer()))

            class FakeDockerEnvironment:
                def __init__(self, **kwargs):
                    pass

            docker_module = types.ModuleType("docker")
            docker_module.from_env = lambda timeout=1800: client
            minisweagent = types.ModuleType("minisweagent")
            environments = types.ModuleType("minisweagent.environments")
            docker_environment = types.ModuleType("minisweagent.environments.docker")
            docker_environment.DockerEnvironment = FakeDockerEnvironment
            modules = {"docker": docker_module, "minisweagent": minisweagent, "minisweagent.environments": environments, "minisweagent.environments.docker": docker_environment}
            task = {"instance_id": "fixture__task-1"}
            snapshot = {"snapshot_tree": "tree", "base_tree": "tree"}
            with mock.patch.dict(sys.modules, modules), \
                 mock.patch.object(study, "isolated_create_container", return_value=FakeContainer()), \
                 mock.patch.object(modern_panel, "pinned_image", return_value=SimpleNamespace(id="image-id")), \
                 mock.patch.object(modern_panel, "prepare_base_snapshot", return_value=snapshot):
                if rejects:
                    with self.assertRaisesRegex(RuntimeError, "isolation differs"):
                        modern_eval.solver_environment(run_dir, task, {"wall_seconds": 60, "action_timeout_seconds": 10}, run_dir)
                    self.assertEqual(removed, [True])
                else:
                    env, container = modern_eval.solver_environment(run_dir, task, {"wall_seconds": 60, "action_timeout_seconds": 10}, run_dir)
                    self.assertEqual(env.study_base_tree, "tree")
                    self.assertEqual(removed, [])

    def test_study_and_eval_gates_share_credential_rule(self):
        for environment in (["PASSWORD=secret"], ["db_token=abc"], ["CREDENTIAL=value"]):
            with self.subTest(environment=environment):
                self.check_study_gate(environment, rejects=True)
                self.check_eval_gate(environment, rejects=True)
        for environment in (["API_KEY="], ["TOKEN="]):
            with self.subTest(environment=environment):
                self.check_study_gate(environment, rejects=False)
                self.check_eval_gate(environment, rejects=False)


if __name__ == "__main__":
    unittest.main()
