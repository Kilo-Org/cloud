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


def check_family(arguments):
    driver_dir, out, cache, instance_ids = arguments
    panel = load_router_panel()
    driver = panel.load_driver(driver_dir)
    spec_path = panel.frozen_spec(out)
    cfg = panel.load_config(driver, out, spec_path)
    results = []
    with panel.adapter(driver, cfg), panel.github_cache(driver, cache, out):
        manifest, cfg, tasks = driver.census.check_candidates(Path(out))
        by_id = {task["instance_id"]: task for task in tasks}
        for task_id in instance_ids:
            task = by_id[task_id]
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
    manifest = panel.check_candidates(driver, out, spec_path)
    families = manifest["families"]
    records = {}
    ready_families = set()
    context = multiprocessing.get_context("spawn")
    with context.Pool(args.workers, maxtasksperchild=1) as pool:
        pending, launched = {}, 0
        while True:
            if driver.census.select_ready(manifest, records, cfg)["complete"]:
                break
            while launched < len(families) and len(pending) < args.workers:
                family = families[launched]
                pending[launched] = pool.apply_async(check_family, ((args.driver_dir, str(out), args.github_cache, family["instance_ids"]),))
                launched += 1
            if not pending:
                break
            done = next((index for index, result in pending.items() if result.ready()), None)
            if done is None:
                next(iter(pending.values())).wait(5)
                continue
            try:
                results = pending.pop(done).get()
            except Exception as error:
                for task_id in families[done]["instance_ids"]:
                    records[task_id] = {"ready": False}
                print(json.dumps({"family": families[done]["repo"], "index": done, "error": f"{type(error).__name__}: {error}"}), flush=True)
                continue
            for task_id, ready in results:
                records[task_id] = {"ready": ready}
            if any(ready for _, ready in results):
                ready_families.add(done)
            print(json.dumps({"family": families[done]["repo"], "index": done, "results": results}), flush=True)
        for result in pending.values():
            result.wait()
    print(json.dumps({"launched": launched, "ready_families": len(ready_families)}))


if __name__ == "__main__":
    main()
