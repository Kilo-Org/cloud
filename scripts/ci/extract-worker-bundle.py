#!/usr/bin/env python3
import re
import shutil
import sys
import tarfile
from pathlib import Path


JS_WHITESPACE = (
    " \t\r\v\f\u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006"
    "\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff"
)


def check_source_map(file: Path) -> None:
    # Match Wrangler's trailing magic-comment scan. It also scans additional
    # modules; an artifact must not make it read a path outside the archive.
    content = file.read_bytes().decode("utf-8").removeprefix("\ufeff")
    for line in reversed(content.split("\n")):
        line = line.strip(JS_WHITESPACE)
        if line.startswith("//# sourceMappingURL="):
            reference = line.removeprefix("//# sourceMappingURL=").strip(JS_WHITESPACE)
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
