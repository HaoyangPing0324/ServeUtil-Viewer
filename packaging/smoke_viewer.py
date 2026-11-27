"""Render a native timeline and save an attached profiler output through the desktop runtime."""

import json
import os
import sys
import time
from contextlib import contextmanager
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import Mock, patch

from serveutil_viewer.desktop import _verify, view


@contextmanager
def choose_destination(destination):
    """Provide a destination in place of the interactive OS save dialog."""
    if sys.platform == "darwin":
        from webview.platforms.cocoa import AppKit

        with patch.object(AppKit, "NSSavePanel") as panels:
            panel = panels.savePanel.return_value
            panel.runModal.return_value = AppKit.NSFileHandlingPanelOKButton
            panel.filename.return_value = str(destination)
            yield
            panel.setNameFieldStringValue_.assert_called_once_with("stacks.txt")
    elif sys.platform == "win32":
        from webview.platforms import edgechromium

        forms = edgechromium.WinForms
        dialog = Mock()

        def choose(_owner):
            assert dialog.FileName == "stacks.txt"
            dialog.FileName = str(destination)
            return forms.DialogResult.OK

        dialog.ShowDialog.side_effect = choose

        class Forms:
            SaveFileDialog = staticmethod(lambda: dialog)

            def __getattr__(self, name):
                return getattr(forms, name)

        with patch.object(edgechromium, "WinForms", Forms()):
            yield
            dialog.ShowDialog.assert_called_once()
    else:
        from qtpy.QtWidgets import QFileDialog

        with patch.object(QFileDialog, "getSaveFileName", return_value=(str(destination), "")) as dialog:
            yield
            dialog.assert_called_once()
            assert Path(dialog.call_args.args[2]).name == "stacks.txt"


def verify_download(window, destination, payload):
    if not _verify(window):
        return False
    with choose_destination(destination):
        window.evaluate_js("""const picker = document.getElementById('profilerOutputs');
            picker.value = '0'; picker.dispatchEvent(new Event('change')); true""")
        deadline = time.monotonic() + 15
        while time.monotonic() < deadline:
            if destination.is_file() and destination.read_bytes() == payload:
                return True
            time.sleep(0.1)
    return False


if __name__ == "__main__":
    with TemporaryDirectory() as tmp:
        root = Path(tmp)
        source = Path(__file__).resolve().parents[1] / "examples/decode.synthetic.json"
        payload = b"aten::mm 24\n"
        (root / "stacks.txt").write_bytes(payload)
        (root / "trace.json").write_bytes(source.read_bytes())
        (root / "capture.json").write_text(json.dumps({
            "engine": "torch", "traces": [{"file": "trace.json", "rank": 0}],
            "profiler_artifacts": [{"cycle": 0, "file": "stacks.txt"}],
        }))
        destination = root / "downloaded.txt"
        if sys.platform.startswith("linux"):
            os.environ["PYWEBVIEW_GUI"] = "qt"
        with patch("serveutil_viewer.desktop._verify", lambda w: verify_download(w, destination, payload)):
            view(root, desktop=True, verify=True)
