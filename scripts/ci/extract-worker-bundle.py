#!/usr/bin/env python3
import re
import shutil
import sys
import tarfile
from pathlib import Path

archive, destination = map(Path, sys.argv[1:])
destination.mkdir()

# The job digest checks transport, not trust. Accept only regular module files;
# never apply archive paths, permissions, links, or configuration to the runner.
with tarfile.open(archive, mode="r|gz") as bundle:
    for entry in bundle:
        if entry.name == "." and entry.isdir():
            continue
        name = entry.name.removeprefix("./")
        if entry.type != tarfile.REGTYPE or not re.fullmatch(
            r"index\.js|[a-zA-Z0-9_-][a-zA-Z0-9_.-]*\.(?:sql|yaml)", name
        ):
            sys.exit("Worker archive contains an unexpected module path or type")
        with bundle.extractfile(entry) as source, (destination / name).open("xb") as target:
            shutil.copyfileobj(source, target)

if not (destination / "index.js").is_file():
    sys.exit("Worker archive is missing index.js")
