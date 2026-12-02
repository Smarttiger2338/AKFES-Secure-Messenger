#!/usr/bin/env python3
"""Check installed-device loader paths, independent of Xcode's injected paths."""
import plistlib
import re
import subprocess
import sys
from pathlib import Path


def output(*arguments):
    return subprocess.check_output(arguments, text=True, stderr=subprocess.DEVNULL)


def runpaths(binary):
    return re.findall(r"cmd LC_RPATH\s+cmdsize \d+\s+path (.*?) \(offset", output("otool", "-l", str(binary)))


def check(bundle):
    info = plistlib.loads((bundle / "Info.plist").read_bytes())
    executable = bundle / info["CFBundleExecutable"]
    images = [executable, *bundle.glob("*.dylib")]
    images += [p / p.stem for p in (bundle / "Frameworks").glob("*.framework")]
    inherited = runpaths(executable)
    errors = []
    for binary in images:
        for line in output("otool", "-L", str(binary)).splitlines()[1:]:
            dependency = line.strip().split(" (", 1)[0]
            if not dependency.startswith("@rpath/"):
                continue
            relative = dependency[len("@rpath/"):]
            # Apple's Swift libraries can be supplied by the device's shared cache.
            if relative.startswith("libswift"):
                continue
            roots = []
            for path in [*runpaths(binary), *inherited]:
                roots.append(Path(path.replace("@executable_path", str(bundle)).replace("@loader_path", str(binary.parent))))
            if not any((root / relative).is_file() for root in roots):
                errors.append(f"{binary.name}: unresolved {dependency}")
    if errors:
        raise SystemExit("\n".join(errors))
    print(f"Device bundle loader check passed ({len(images)} Mach-O images)")


if __name__ == "__main__":
    check(Path(sys.argv[1]).resolve())
