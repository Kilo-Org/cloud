#!/usr/bin/env python3
import re
import shutil
import sys
import tarfile
from pathlib import Path


def check_source_map(file: Path) -> None:
    # Match Wrangler's trailing magic-comment scan. It also scans additional
    # modules; an artifact must not make it read a path outside the archive.
    for line in reversed(file.read_bytes().decode("utf-8").split("\n")):
        line = line.strip()
        if line.startswith("//# sourceMappingURL="):
            reference = line.removeprefix("//# sourceMappingURL=").strip()
            if file.name != "index.js" or reference != "index.js.map":
                sys.exit("Worker archive contains an unexpected source map reference")
            return
        if line and not line.startswith(("//#", "//@")):
            return


archive, destination = map(Path, sys.argv[1:])
destination.mkdir()

# The job digest checks transport, not trust. Accept only regular bundle files;
# never apply archive paths, permissions, links, or configuration to the runner.
with tarfile.open(archive, mode="r|gz") as bundle:
    for entry in bundle:
        if entry.name == "." and entry.isdir():
            continue
        name = entry.name.removeprefix("./")
        if entry.type != tarfile.REGTYPE or not re.fullmatch(
            r"index\.js(?:\.map)?|[a-zA-Z0-9_-][a-zA-Z0-9_.-]*\.(?:sql|yaml)", name
        ):
            sys.exit("Worker archive contains an unexpected module path or type")
        with bundle.extractfile(entry) as source, (destination / name).open("xb") as target:
            shutil.copyfileobj(source, target)
        if name != "index.js.map":
            check_source_map(destination / name)

if not (destination / "index.js").is_file():
    sys.exit("Worker archive is missing index.js")
