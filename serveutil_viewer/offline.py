"""Package the pinned viewer assets for an exported, single-file report."""

import base64
import gzip
import hashlib
import io
import json
import logging
import shutil
import subprocess
import tempfile
from functools import lru_cache
from importlib.resources import files
from pathlib import Path
from zipfile import ZipFile

import ijson

from .native_view import workspace_assets


def _compressed_download(path):
    encoded = io.BytesIO()
    with path.open("rb") as raw, gzip.GzipFile(fileobj=encoded, mode="wb", compresslevel=3, mtime=0) as compressed:
        shutil.copyfileobj(raw, compressed)
    return base64.b64encode(encoded.getbuffer()).decode("ascii")


def _write_original(source, output):
    payload = source["payload"]
    if source.get("compress_attachment"):
        # The outer gzip envelope belongs to the HTML, not the source file.
        with tempfile.TemporaryFile() as attachment:
            _decode_payload(payload, attachment)
            attachment.seek(0)
            with gzip.GzipFile(fileobj=attachment) as raw:
                shutil.copyfileobj(raw, output)
    else:
        _decode_payload(payload, output)


def _decode_payload(payload, stream):
    for i in range(0, len(payload), 1024 * 1024):
        stream.write(base64.b64decode(payload[i:i + 1024 * 1024]))


def _capture_groups(entries, available):
    """Return distinct multi-file selections exposed by the timeline source picker."""
    partitions = {}
    visible = []
    for i, entry in enumerate(entries):
        if entry.get("pending") or entry["file"] not in available:
            continue
        visible.append(entry["file"])
        node = entry.get("node")
        rank = str(entry["rank"] if entry.get("rank") is not None else i)
        keys = [("rank", rank), ("cycles", node, rank)]
        if node:
            keys.append(("node", node))
        for key in keys:
            partitions.setdefault(key, []).append(entry["file"])
    selections = [tuple(visible)]
    selections.extend(tuple(names) for names in partitions.values())
    return list(dict.fromkeys(names for names in selections if len(names) > 1))


def prepare_capture_download(manifest, sources):
    """Attach exact Chrome exports for the global, node, rank and cycle selections."""
    rows = {s.get("relative_path") or s.get("sourcePath"): s for s in sources
            if s["kind"] in {"folder", "trace", "auxiliary"}}
    entries = [e for e in manifest["traces"] if not e.get("pending") and e["file"] in rows]
    by_name = {e["file"]: e for e in entries}
    groups = [g for g in _capture_groups(manifest["traces"], rows)
              if all(n.lower().endswith((".json", ".json.gz")) for n in g)]
    if not groups or len(by_name) != len(entries):
        return
    try:
        from serveutil.raw_trace import export_full
    except ImportError:
        return
    with tempfile.TemporaryDirectory() as temp:
        capture = Path(temp) / "capture"
        capture.mkdir()
        output = Path(temp) / "full.json"
        # Stage each attachment once. Use only the snapshot embedded in the HTML.
        errors = (ValueError, OSError, EOFError, ijson.JSONError)
        unavailable = set()
        logger = logging.getLogger(__name__)
        for name in dict.fromkeys(n for group in groups for n in group):
            try:
                path = Path(name)
                if path.is_absolute() or ".." in path.parts or path == Path("capture.json"):
                    raise ValueError("expected a trace path relative to the capture")
                dest = capture / path
                dest.parent.mkdir(parents=True, exist_ok=True)
                with dest.open("xb") as raw:
                    _write_original(rows[name], raw)
            except errors as exc:
                logger.warning("Could not stage %s for Chrome export: %s", name, exc)
                unavailable.add(name)
        for members in groups:
            if not unavailable.isdisjoint(members):
                continue
            selected = {**manifest, "traces": [by_name[n] for n in members]}
            (capture / "capture.json").write_text(json.dumps(selected), encoding="utf-8")
            try:
                export_full(capture, output)
                download = {"members": list(members), "payload": _compressed_download(output)}
            except errors as exc:
                logger.warning("Could not export selected workers %s: %s", members, exc)
                continue
            first = rows[members[0]]
            if len(members) == len(entries):
                first["fullCapture"] = download
            else:
                first.setdefault("captureSubsets", []).append(download)


def _convert_to_json(converter, source, directory):
    input_path = directory / "input"
    with input_path.open("wb") as stream:
        _write_original(source, stream)
    output_path = directory / "trace.json"
    subprocess.run([converter, "json", str(input_path), str(output_path)],
                   stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=True)
    if not output_path.stat().st_size:
        raise ValueError("traceconv produced an empty file")
    return _compressed_download(output_path)


def prepare_conversions(sources):
    """Prepare Chrome JSON downloads for binary recordings when traceconv is installed."""
    converter = shutil.which("traceconv")
    if not converter:
        return sources
    converted = []
    for source in sources:
        name = source.get("name", "").lower().removesuffix(".gz")
        if (source.get("kind") in {"folder", "trace", "auxiliary", "variant", "export"}
                and name.endswith((".pftrace", ".perfetto-trace", ".proto"))
                and source.get("payload") and not source.get("chromeJson")):
            with tempfile.TemporaryDirectory() as temp:
                try:
                    source = {**source, "chromeJson": _convert_to_json(converter, source, Path(temp))}
                except (OSError, ValueError, subprocess.CalledProcessError) as exc:
                    logging.getLogger(__name__).warning("Could not prepare the JSON download for %s: %s",
                                                        source["name"], exc)
        converted.append(source)
    return converted


def _replace_once(script, original, replacement):
    if script.count(original) != 1:
        raise ValueError(f"Unexpected offline entry point in pinned UI: {original!r}")
    return script.replace(original, replacement)


@lru_cache(maxsize=1)
def runtime_json():
    vendor = files("serveutil_viewer").joinpath("vendor")
    paths, payloads = {}, {}
    with vendor.joinpath("perfetto-ui.zip").open("rb") as src, ZipFile(src) as archive:
        overrides = workspace_assets(archive)
        bundle = overrides["frontend_bundle.js"]
        for filename in (b"syntaqlite-runtime.js", b"syntaqlite-runtime.wasm", b"syntaqlite-sqlite.wasm"):
            bundle = _replace_once(bundle, b'new URL("/' + filename + b'", "" + __perfetto_import_meta_url__).href',
                                   b'window.serveutilAssetUrls["assets/' + filename + b'"]')
        # The file-origin iframe has its own offline CSP and receives its selected
        # File directly from the parent. Both use the same upstream FILE importer.
        changes = (
            (b"return rootUrl + relPath;", b"return window.serveutilAssetUrls[relPath];"),
            (b"setupContentSecurityPolicy();", b"/* Offline CSP set by the report. */"),
            (b"checkHttpRpcConnection().then(() => {", b"Promise.resolve().then(() => {"),
            (b"const cached = await cacheTrace(traceSource, uuid);", b"const cached = false;"),
            (b'if (app.httpRpc.newEngineMode === "USE_HTTP_RPC_IF_AVAILABLE") useRpc = (await HttpRpcEngine.checkConnection()).connected;',
             b"useRpc = false;"),
            (b'window.addEventListener("message", postMessageHandler, { passive: true });',
             b"window.serveutilOfflineReady(file => app.openTraceFromFile(file));"),
            (b"document.head.append(script);\n\t\tsetTimeout(() => scriptLoaded.resolve(globals), SCRIPT_LOAD_TIMEOUT_MS);",
             b"scriptLoaded.resolve(globals);"),
            (b"async function convertTrace(trace, opts) {",
             b"async function convertTrace(trace, opts) {\n"
             b"if (window.serveutilOfflineConvert) return window.serveutilOfflineConvert(trace, opts);"),
            (b"function maybeShowErrorDialog(err) {",
             b"function maybeShowErrorDialog(err) {\nif (err.serveutilConversion) {"
             b"showModal({title: err.title, content: err.message, buttons:[{text:'OK',primary:true}]}); return; }"),
            (b"const worker = this.worker;\n\t\t\tensureExists(precompiledWasmModule)",
             b"const worker = this.worker; worker.addEventListener('message', e => {"
             b"if (e.data?.serveutilInitError) window.serveutilOfflineFailure(e.data.serveutilInitError); });\n"
             b"\t\t\tensureExists(precompiledWasmModule)"),
            (b"AppImpl.instance.serviceWorkerController.install();", b"/* Packaged assets. */"),
            (b"app.analytics.initialize();", b"/* Local file. */"),
        )
        for original, replacement in changes:
            bundle = _replace_once(bundle, original, replacement)
        overrides["frontend_bundle.js"] = bundle
        overrides["engine_bundle.js"] = _replace_once(
            archive.read("engine_bundle.js"), b"wasmBridge.initialize(data.port, data.wasmModule);",
            b"wasmBridge.initialize(data.port, data.wasmModule).catch(e => self.postMessage({serveutilInitError:String(e)}));")
        overrides["LICENSE.txt"] = vendor.joinpath("Perfetto-LICENSE.txt").read_bytes()
        for name in sorted(set(archive.namelist()) | overrides.keys()):
            if name.endswith("/") or name in {"index.html", "traceconv_bundle.js", "traceconv.wasm"}:
                continue
            data = overrides[name] if name in overrides else archive.read(name)
            key = hashlib.sha256(data).hexdigest()
            paths[name] = key
            if key not in payloads:
                payloads[key] = base64.b64encode(gzip.compress(data, compresslevel=3, mtime=0)).decode("ascii")
    return json.dumps({"paths": paths, "payloads": payloads}, separators=(",", ":"))
