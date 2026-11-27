"""Open a trace in a browser or a native application window."""

import argparse
import tempfile
import threading
import time
import webbrowser
from pathlib import Path

from .report import render
from .native_view import viewer_server


def _configure_qt_downloads(window):
    if type(window.native).__module__ != "webview.platforms.qt":
        return
    from qtpy import QT_VERSION

    if not QT_VERSION.startswith("6."):
        return
    from qtpy.QtCore import QStandardPaths
    from qtpy.QtWidgets import QFileDialog

    def save(request):
        directory = QStandardPaths.writableLocation(QStandardPaths.StandardLocation.DownloadLocation)
        suggested = Path(directory) / Path(request.downloadFileName()).name
        filename, _ = QFileDialog.getSaveFileName(
            window.native, window.localization["global.saveFile"], str(suggested)
        )
        if filename:
            destination = Path(filename)
            request.setDownloadDirectory(str(destination.parent))
            request.setDownloadFileName(destination.name)
            request.accept()

    # pywebview 6 uses Qt 5's setPath(). Qt 6 sets the directory and name separately.
    signal = window.native.webview.page().profile().downloadRequested
    signal.disconnect(window.native.on_download_requested)
    signal.connect(save)


def _verify(window):
    # The native load event precedes decompression and drawing for large reports.
    deadline = time.monotonic() + 60
    while time.monotonic() < deadline:
        if window.evaluate_js("!document.getElementById('nativePanel').hidden"):
            if window.evaluate_js("""(() => {
                const frame = document.querySelector('#nativeFrame iframe');
                const doc = frame && frame.contentDocument;
                return !!(doc && frame.contentWindow.serveutilTimeline?.trackCount &&
                    doc.querySelector('.pf-ui-main canvas'));
            })()"""):
                return True
        elif window.evaluate_js("!document.getElementById('png').disabled"):
            if not window.evaluate_js("""
                document.getElementById('view').value = 'operator';
                document.getElementById('view').dispatchEvent(new Event('change'));
                document.querySelector('#summary').textContent.includes('trace(s)') &&
                !document.getElementById('depthControl').hidden && document.querySelector('canvas').width > 0;
            """):
                return False
            if not window.evaluate_js(
                "document.getElementById('nativeSources').options.length > 0"
            ):
                return True
            window.evaluate_js("""const view = document.getElementById('view');
                view.value = 'raw'; view.dispatchEvent(new Event('change')); true""")
        time.sleep(0.1)
    return False


def _desktop(path, verify):
    try:
        import webview
    except ImportError as exc:
        raise RuntimeError(
            "Install the desktop extra with pip install 'serveutil-viewer[desktop]'"
        ) from exc
    webview.settings["ALLOW_DOWNLOADS"] = True
    with tempfile.TemporaryDirectory(prefix="serveutil-viewer-") as tmp:
        document = Path(tmp) / "report.html"
        render(path, document, standalone=False)
        with viewer_server(document) as url:
            window = webview.create_window("ServeUtil Viewer", url=url, width=1340, height=860)
            window.events.before_show += _configure_qt_downloads
            if not verify:
                webview.start(private_mode=True)
                return
            passed = []

            def inspect():
                try:
                    passed.append(_verify(window))
                finally:
                    window.destroy()

            window.events.loaded += inspect
            timeout = threading.Timer(85, window.destroy)
            timeout.start()
            try:
                webview.start(private_mode=True)
            finally:
                timeout.cancel()
            if passed != [True]:
                raise RuntimeError("The desktop runtime could not render the report")


def view(path=None, desktop=False, verify=False):
    path = Path(path).resolve() if path else None
    if desktop:
        return _desktop(path, verify)
    with tempfile.TemporaryDirectory(prefix="serveutil-viewer-") as tmp:
        document = Path(tmp) / "report.html"
        render(path, document, standalone=False)
        with viewer_server(document) as url:
            print(f"ServeUtil viewer: {url} (Ctrl+C to close)", flush=True)
            webbrowser.open(url)
            try:
                threading.Event().wait()
            except KeyboardInterrupt:
                pass


def main():
    parser = argparse.ArgumentParser(
        description="Open an inference trace in the ServeUtil desktop viewer."
    )
    parser.add_argument("path", nargs="?")
    parser.add_argument(
        "--verify",
        action="store_true",
        help="open the report, check the native renderer, then exit",
    )
    args = parser.parse_args()
    view(args.path, desktop=True, verify=args.verify)
