"""Compare a trace opened in stock Perfetto and ServeUtil Viewer in Chromium."""

import argparse
import hashlib
import json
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
        ' ORDER BY ' + order + ' LIMIT 4096' + (byId ? '' : ' OFFSET ' + rows));
      rows += result.rows.length;
      if (result.rows.length) batches.push(await hash(result.rows));
      if (result.rows.length < 4096) break;
      if (byId) lastId = BigInt(result.rows.at(-1)[columns.indexOf('id')]);
    }
    tables[name] = {columns, rows, hash: await hash(batches)};
  }
  return {
    tables,
    tracks: app.trace.currentWorkspace.flatTracks.filter(n => n.uri).map(n =>
      JSON.stringify([n.uri, n.name, n.getAncestors().map(a => a.name)])),
    commands: app.commands.getCommands().map(c => JSON.stringify([c.id, c.defaultHotkey])),
    menu: app.sidebar.menuItems.valuesAsArray().filter(i => i.section === 'current_trace')
      .map(i => i.href || i.commandId || i.text),
  };
}"""


def inspect(browser, url, path, stock):
    page = browser.new_page()
    try:
        page.goto(url)
        if stock:
            page.locator('input[type="file"]').first.set_input_files(path)
            page.wait_for_function("window.app?.trace && !app.isLoadingTrace", timeout=120000)
            frame = page.main_frame
        else:
            page.locator("#file").set_input_files(path)
            page.wait_for_function(
                "document.querySelector('#nativeFrame iframe')?.contentWindow.serveutilTimeline",
                timeout=120000,
            )
            frame = next(frame for frame in page.frames if "/perfetto/" in frame.url)
        return frame.evaluate(INVENTORY)
    finally:
        page.close()


def verify(paths, directory):
    with TemporaryDirectory() as tmp, ZipFile(ROOT / "serveutil_viewer/vendor/perfetto-ui.zip") as archive:
        archive.extractall(tmp)
        with site(tmp) as upstream, site(directory) as viewer, sync_playwright() as pw:
            browser = pw.chromium.launch()
            for path in paths:
                original = inspect(browser, upstream, path, stock=True)
                adapted = inspect(browser, viewer, path, stock=False)
                tables = original["tables"]
                different = [name for name, table in tables.items() if adapted["tables"].get(name) != table]
                if different:
                    raise ValueError(f"{path.name}: different SQL contents in {different}")
                for key in ("tracks", "commands", "menu"):
                    missing = Counter(original[key]) - Counter(adapted[key])
                    if missing:
                        raise ValueError(f"{path.name}: missing {key}: {dict(missing)}")
                digest = hashlib.sha256()
                with path.open("rb") as source:
                    for chunk in iter(lambda: source.read(1024 * 1024), b""):
                        digest.update(chunk)
                print(json.dumps(dict(file=path.name, sha256=digest.hexdigest(), tables=len(tables),
                                      nonempty=sum(table["rows"] > 0 for table in tables.values()),
                                      tracks=len(original["tracks"]), commands=len(original["commands"]),
                                      menu=len(original["menu"])), sort_keys=True), flush=True)
            browser.close()


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("traces", type=Path, nargs="+")
    parser.add_argument("--site", type=Path, default=ROOT / "dist/site")
    args = parser.parse_args()
    verify(args.traces, args.site)
