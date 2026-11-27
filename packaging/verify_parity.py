"""Compare a trace opened in stock Perfetto and ServeUtil Viewer in Chromium."""

import argparse
import gzip
import hashlib
import json
import tarfile
from collections import Counter
from contextlib import contextmanager
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from tempfile import TemporaryDirectory
from threading import Thread
from zipfile import ZipFile

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[1]


@contextmanager
def site(directory):
    class QuietHandler(SimpleHTTPRequestHandler):
        def log_message(self, *args):
            pass

    with ThreadingHTTPServer(("127.0.0.1", 0), partial(QuietHandler, directory=directory)) as server:
        thread = Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            yield f"http://127.0.0.1:{server.server_port}/"
        finally:
            server.shutdown()
            thread.join()


# Compare typed cells, including 64-bit timestamps and binary arguments. Chunked
# reads keep the browser working set independent of the number of trace rows.
INVENTORY = """async () => {
  const app = window.app;
  const query = async sql => {
    const result = await app.trace.engine.query(sql);
    const columns = result.columns(), rows = [];
    for (const it = result.iter({}); it.valid(); it.next()) {
      rows.push(columns.map(c => it.get(c)));
    }
    return {columns, rows};
  };
  const encode = (key, value) => typeof value === 'bigint' ? {integer: String(value)} :
    value instanceof Uint8Array ? {bytes: Array.from(value)} : value;
  const hash = async value => {
    const data = new TextEncoder().encode(JSON.stringify(value, encode));
    const digest = await crypto.subtle.digest('SHA-256', data);
    return Array.from(new Uint8Array(digest), x => x.toString(16).padStart(2,'0')).join('');
  };
  const quote = name => '"' + name.replaceAll('"','""') + '"';
  const names = await query("SELECT name FROM perfetto_tables UNION SELECT name FROM sqlite_master WHERE type='view' ORDER BY name");
  const tables = {};
  for (const [name] of names.rows) {
    if (name.startsWith('serveutil_')) continue;
    const table = quote(name);
    const {columns} = await query('SELECT * FROM ' + table + ' LIMIT 0');
    // Preserve the rows and metadata for import timings. Each engine measures
    // its own wall clock when opening the file, so normalize only those values.
    const stats = name === 'stats' || name === '__intrinsic_stats';
    const projection = columns.map(c => stats && c === 'value' ?
      "CASE WHEN name IN ('guess_trace_type_duration_ns','parse_trace_duration_ns') THEN 0 ELSE value END AS value" :
      quote(c)).join(',');
    const byId = columns.includes('id') && Number((await query(
      'SELECT count(*) = count(DISTINCT id) AS unique_ids FROM ' + table
    )).rows[0][0]) === 1;
    const order = byId ? 'id' : columns.map(quote).join(',');
    const batches = [];
    let rows = 0, lastId;
    while (true) {
      const after = byId && lastId !== undefined ?
        ' WHERE id > ' + lastId : '';
      const result = await query('SELECT ' + projection + ' FROM ' + table + after +
        ' ORDER BY ' + order + ' LIMIT 32768' + (byId ? '' : ' OFFSET ' + rows));
      rows += result.rows.length;
      // Amortize engine round trips while retaining the same canonical hash chunks.
      for (let j = 0; j < result.rows.length; j += 4096)
        batches.push(await hash(result.rows.slice(j, j + 4096)));
      if (result.rows.length < 32768) break;
      if (byId) lastId = BigInt(result.rows.at(-1)[columns.indexOf('id')]);
    }
    tables[name] = {columns, rows, hash: await hash(batches)};
  }
  return {
    tables,
    downloadableBytes: app.trace.traceInfo.downloadable ? (await app.trace.getTraceFile()).size : null,
    tracks: app.trace.currentWorkspace.flatTracks.filter(n => n.uri).map(n =>
      JSON.stringify([n.uri, n.name, n.getAncestors().map(a => a.name)])),
    commands: app.commands.getCommands().map(c => JSON.stringify([c.id, c.defaultHotkey])),
    menu: app.sidebar.menuItems.valuesAsArray().filter(i => i.section === 'current_trace')
      .map(i => i.href || i.commandId || i.text),
  };
}"""


def digest(stream):
    result = hashlib.sha256()
    for chunk in iter(lambda: stream.read(1024 * 1024), b""):
        result.update(chunk)
    return result.hexdigest()


def check_outputs(page, capture):
    manifest = json.loads((capture / "capture.json").read_text(encoding="utf-8"))
    declared = {item["file"] for item in manifest.get("profiler_artifacts", [])}
    legacy = {item["file"] for item in manifest["traces"] if item.get("native_output")}
    verified = set()
    for index, name in enumerate(page.evaluate("profilerOutputs.map(s => s.sourcePath)")):
        path = (capture / name).resolve()
        if name not in declared | legacy or not path.is_relative_to(capture.resolve()):
            raise ValueError(f"Unexpected profiler output {name}")
        if not path.is_file() and name in declared:
            continue
        with page.expect_download() as download:
            page.locator("#profilerOutputs").select_option(str(index))
        with path.open("rb") as source, download.value.path().open("rb") as saved:
            if digest(source) != digest(saved):
                raise ValueError(f"Profiler output differs for {name}")
        verified.add(name)
    if any((capture / name).is_file() for name in declared - verified):
        raise ValueError("Missing profiler output")
    return verified & legacy


def check_members(capture, exported, side_files=()):
    entries = json.loads((capture / "capture.json").read_text(encoding="utf-8"))["traces"]
    originals = [(capture / entry["file"]).resolve() for entry in entries]
    if any(not path.is_relative_to(capture.resolve()) for path in originals):
        raise ValueError("Trace outside capture directory")
    originals = [path for entry, path in zip(entries, originals, strict=True)
                 if entry["file"] not in side_files and not entry.get("pending")
                 and (path.is_file() or not entry.get("export_error"))]
    if len(originals) == 1:
        with originals[0].open("rb") as source, exported.open("rb") as saved:
            if digest(source) != digest(saved):
                raise ValueError(f"Original bytes differ for {originals[0].name}")
        return
    with tarfile.open(exported) as archive:
        members = json.load(archive.extractfile("perfetto_manifest.json"))["perfetto_manifest"]["files"]
        for path, member in zip(originals, members, strict=True):
            with path.open("rb") as source:
                compressed = source.read(2) == b"\x1f\x8b"
            with (gzip.open if compressed else open)(path, "rb") as source, archive.extractfile(member["path"]) as saved:
                if digest(source) != digest(saved):
                    raise ValueError(f"Original bytes differ for {path.name}")


def inspect(browser, url, path, stock, exported=None):
    offline = url.startswith("file:")
    page = browser.new_page(offline=offline)
    try:
        page.goto(url)
        if stock:
            page.locator('input[type="file"]').first.set_input_files(path)
            page.wait_for_function("window.app?.trace && !app.isLoadingTrace", timeout=120000)
            frame = page.main_frame
        else:
            if not offline:
                page.locator("#captureFolder" if path.is_dir() else "#file").set_input_files(path)
            page.wait_for_function(
                "document.querySelector('#nativeFrame iframe')?.contentWindow.serveutilTimeline",
                timeout=120000,
            )
            frame = page.locator("#nativeFrame iframe").element_handle().content_frame()
            if exported is not None:
                with page.expect_download(timeout=120000) as download:
                    page.locator("#saveOriginal").click()
                download.value.save_as(exported)
                check_members(path, exported, check_outputs(page, path))
        # All tracks are registered. Painting them while hashing the SQL tables
        # competes with the trace engine on headless software renderers.
        frame.add_style_tag(content="body { visibility: hidden !important; }")
        return frame.evaluate(INVENTORY)
    finally:
        page.close()


def verify(paths, directory, offline=False):
    with TemporaryDirectory() as tmp, ZipFile(ROOT / "serveutil_viewer/vendor/perfetto-ui.zip") as archive:
        archive.extractall(tmp)
        with site(tmp) as upstream, site(directory) as viewer, sync_playwright() as pw:
            browser = pw.chromium.launch(args=["--disable-gpu", "--disable-software-rasterizer"])
            for path in paths:
                with TemporaryDirectory() as saved:
                    exported = Path(saved) / "original-trace" if path.is_dir() else None
                    report_url = viewer
                    if offline:
                        from serveutil_viewer.report import render
                        report = Path(saved) / "capture.html"
                        render(path, report)
                        report_url = report.as_uri()
                    adapted = inspect(browser, report_url, path, stock=False, exported=exported)
                    original_path = exported or path
                    original = inspect(browser, upstream, original_path, stock=True)
                    with original_path.open("rb") as source:
                        checksum = digest(source)
                tables = original["tables"]
                different = [name for name, table in tables.items() if adapted["tables"].get(name) != table]
                if different:
                    raise ValueError(f"{path.name}: different SQL contents in {different}")
                if adapted["downloadableBytes"] != original["downloadableBytes"]:
                    raise ValueError(f"{path.name}: the original trace download differs in availability or size")
                for key in ("tracks", "commands", "menu"):
                    missing = Counter(original[key]) - Counter(adapted[key])
                    if missing:
                        raise ValueError(f"{path.name}: missing {key}: {dict(missing)}")
                print(json.dumps(dict(file=path.name, sha256=checksum, downloadable_bytes=original["downloadableBytes"], tables=len(tables),
                                      nonempty=sum(table["rows"] > 0 for table in tables.values()),
                                      tracks=len(original["tracks"]), commands=len(original["commands"]),
                                      menu=len(original["menu"])), sort_keys=True), flush=True)
            browser.close()


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("traces", type=Path, nargs="+")
    parser.add_argument("--site", type=Path, default=ROOT / "dist/site")
    parser.add_argument("--offline", action="store_true", help="Open the exported HTML with browser networking disabled")
    args = parser.parse_args()
    verify(args.traces, args.site, args.offline)
