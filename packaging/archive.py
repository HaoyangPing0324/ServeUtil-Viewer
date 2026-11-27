"""Verify the frozen viewer against a real model report, then preserve executable modes."""

import os
import platform
import shutil
import subprocess
import sys
from pathlib import Path
from tempfile import TemporaryDirectory

from native_trace import BINARY_TRACE

root = Path("dist").resolve()
report = Path("examples/h20-decode.html").resolve()
if sys.platform == "darwin":
    folder = root / "ServeUtil-Viewer.app"
    program = folder / "Contents" / "MacOS" / "ServeUtil-Viewer"
else:
    folder = root / "ServeUtil-Viewer"
    program = folder / ("ServeUtil-Viewer.exe" if os.name == "nt" else "ServeUtil-Viewer")
subprocess.run([str(program), "--verify", str(report)], check=True, timeout=120)
subprocess.run(
    [str(program), "--verify", str(report.with_name("decode.synthetic.json"))],
    check=True,
    timeout=120,
)
with TemporaryDirectory() as tmp:
    trace = Path(tmp) / "native.pftrace"
    trace.write_bytes(BINARY_TRACE)
    subprocess.run([str(program), "--verify", str(trace)], check=True, timeout=120)
name = f"ServeUtil-Viewer-{platform.system()}-{platform.machine()}"
shutil.make_archive(
    str(root / name), "zip" if os.name == "nt" else "gztar", root, folder.name
)
