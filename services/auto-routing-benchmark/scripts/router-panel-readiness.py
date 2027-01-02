"""Check frozen panel candidates in parallel, one repository per worker process.

Writes the same per-task readiness records as census_panel.readiness. The sequential
`router-panel.py readiness` command then selects the panel from these records in the frozen
seed order, so parallel checking never changes which tasks enter the panel.
"""
import argparse
import importlib.util
import json
import multiprocessing
from pathlib import Path


def load_router_panel():
    spec = importlib.util.spec_from_file_location("router_panel", Path(__file__).with_name("router-panel.py"))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def load_canonical_records(driver, out, manifest):
    census = driver.census
    expected_hashes = census.implementation_hashes()
    expected_candidates = census.study.digest(manifest)
    records = {}
    for family in manifest["families"]:
        for task_id in family["instance_ids"]:
            path = Path(out) / "readiness-tasks" / f"{task_id}.json"
            if not path.exists():
                continue
            record = census.study.load(path)
            if not isinstance(record, dict) or record.get("candidates_sha256") != expected_candidates or record.get("implementation_hashes") != expected_hashes:
                raise RuntimeError(f"Interrupted readiness record has mismatched provenance: {task_id}")
            if not isinstance(record.get("ready"), bool):
                raise RuntimeError(f"Readiness record has no terminal decision: {task_id}")
            records[task_id] = record
    return records


def family_decided(family, records):
    task_ids = family["instance_ids"]
    return any(records.get(task_id, {}).get("ready") is True for task_id in task_ids) or all(task_id in records for task_id in task_ids)


def selection_manifest(manifest, records, failed_families):
    if not failed_families:
        return manifest
    families = []
    for index, family in enumerate(manifest["families"]):
        if index in failed_families:
            task_ids = [task_id for task_id in family["instance_ids"] if task_id in records]
            if not task_ids:
                continue
            families.append({**family, "instance_ids": task_ids})
        else:
            families.append(family)
    return {**manifest, "families": families}


def check_family(arguments):
    driver_dir, out, cache, cfg, manifest, tasks = arguments
    panel = load_router_panel()
    driver = panel.load_driver(driver_dir)
    results = []
    with panel.adapter(driver, cfg), panel.github_cache(driver, cache, out):
        for task in tasks:
            task_id = task["instance_id"]
            record_path = Path(out) / "readiness-tasks" / f"{task_id}.json"
            existed = record_path.exists()
            record = driver.census.readiness_record(Path(out), task, manifest, cfg)
            if not existed:
                driver.census.record_image_removal(Path(out), task)
            results.append((task_id, record["ready"]))
            if record["ready"]:
                break
    return results


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--driver-dir", required=True)
    parser.add_argument("--out", required=True)
    parser.add_argument("--github-cache", required=True)
    parser.add_argument("--workers", type=int, default=6)
    args = parser.parse_args()
    out = Path(args.out).resolve()
    panel = load_router_panel()
    driver = panel.load_driver(args.driver_dir)
    spec_path = panel.frozen_spec(out)
    cfg = panel.load_config(driver, out, spec_path)
    with panel.adapter(driver, cfg):
        manifest, candidate_cfg, tasks = driver.census.check_candidates(out)
    by_id = {task["instance_id"]: task for task in tasks}
    families = manifest["families"]
    context = multiprocessing.get_context("spawn")
    with context.Pool(args.workers, maxtasksperchild=1) as pool:
        pending, next_family, launched = {}, 0, 0
        failed_families = set()
        records = None
        while True:
            if records is None:
                records = load_canonical_records(driver, out, manifest)
            if driver.census.select_ready(selection_manifest(manifest, records, failed_families), records, cfg)["complete"]:
                break
            while next_family < len(families) and len(pending) < args.workers:
                index = next_family
                next_family += 1
                family = families[index]
                if family_decided(family, records):
                    continue
                family_tasks = [by_id[task_id] for task_id in family["instance_ids"]]
                pending[index] = pool.apply_async(check_family, ((args.driver_dir, str(out), args.github_cache, candidate_cfg, manifest, family_tasks),))
                launched += 1
            if not pending:
                break
            done = next((index for index, result in pending.items() if result.ready()), None)
            if done is None:
                next(iter(pending.values())).wait(5)
                records = None
                continue
            try:
                pending.pop(done).get()
            except Exception as error:
                failed_families.add(done)
                print(json.dumps({"family": families[done]["repo"], "index": done, "error": f"{type(error).__name__}: {error}"}), flush=True)
                records = None
                continue
            records = load_canonical_records(driver, out, manifest)
            results = []
            for task_id in families[done]["instance_ids"]:
                if task_id not in records:
                    continue
                results.append((task_id, records[task_id]["ready"]))
                if records[task_id]["ready"]:
                    break
            print(json.dumps({"family": families[done]["repo"], "index": done, "results": results}), flush=True)
        if pending:
            for index, result in pending.items():
                result.wait()
                try:
                    result.get()
                except Exception as error:
                    failed_families.add(index)
                    print(json.dumps({"family": families[index]["repo"], "index": index, "error": f"{type(error).__name__}: {error}"}), flush=True)
            records = load_canonical_records(driver, out, manifest)
    ready_families = [index for index, family in enumerate(families) if any(records.get(task_id, {}).get("ready") is True for task_id in family["instance_ids"])]
    print(json.dumps({"launched": launched, "ready_families": len(ready_families)}))


if __name__ == "__main__":
    main()
