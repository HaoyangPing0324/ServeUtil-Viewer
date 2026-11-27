// Hand unchanged trace bytes to the upstream engine through its documented API.
const nativePanel = document.getElementById("nativePanel");
const nativeSources = document.getElementById("nativeSources");
const nativeStatus = document.getElementById("nativeStatus");
let originals = JSON.parse(document.getElementById("raw-sources").textContent);
const preparedDownloads = new WeakMap();
const captureDownloads = new WeakMap();
function registerCaptureDownload(sources) {
  const groups = sources.flatMap(s => [s.fullCapture, ...(Array.isArray(s.captureSubsets) ? s.captureSubsets : [])]).filter(Boolean);
  if (!groups.length) return;
  const byPath = new Map(sources.filter(s => ["folder", "trace", "auxiliary"].includes(s.kind))
    .map(s => [s.relative_path || s.sourcePath, s]));
  const downloads = new Map();
  for (const group of groups) {
    if (Array.isArray(group.members) && group.members.length && typeof group.payload === "string" &&
        group.members.every(path => byPath.has(path))) {
      downloads.set(JSON.stringify(group.members), group.payload);
    }
  }
  for (const [path, source] of byPath) captureDownloads.set(source, {downloads, path});
}
function preparedJson(src) {
  if (!src.members) return src.chromeJson || preparedDownloads.get(src.file);
  const entries = src.members.map(s => captureDownloads.get(s.file || s));
  const downloads = entries[0]?.downloads;
  if (downloads && entries.every(entry => entry?.downloads === downloads)) {
    return downloads.get(JSON.stringify(entries.map(entry => entry.path)));
  }
}
function timelineFile(win, blob, src) {
  const file = new win.File([blob], src.name);
  const payload = preparedJson(src);
  win.serveutilPreparedJson = candidate => {
    if (candidate === file && payload) return originalBlob({payload, compress_attachment:true});
  };
  return file;
}
let profilerOutputs = [];
const outputPicker = document.getElementById("profilerOutputs");
const saveOriginal = document.getElementById("saveOriginal");
const embeddedRuntime = document.getElementById("offline-runtime");
let offlineReport = location.protocol === "file:" && !embeddedRuntime;
if (offlineReport) {
  document.querySelector(".reportActions").prepend(nativeSources.parentElement, saveOriginal);
}
let nativeFrame,
  nativeOrigin,
  nativeGeneration = 0,
  pendingSource;

// Fit the timeline below the visible controls at any width or zoom level.
const fitTimeline = () => {
  if (nativePanel.hidden) return;
  const top = nativePanel.getBoundingClientRect().top + window.scrollY;
  nativePanel.style.height = Math.max(260, document.documentElement.clientHeight - top) + "px";
};
const layoutObserver = new ResizeObserver(fitTimeline);
for (const el of document.querySelectorAll("header, .title, .controls")) layoutObserver.observe(el);
window.addEventListener("resize",fitTimeline);
function setOriginals(sources) {
  profilerOutputs = sources.filter(s => s.kind === "artifact");
  sources = sources.filter(s => s.kind !== "artifact");
  outputPicker.length = 1;
  outputPicker.hidden = !profilerOutputs.length;
  const labels = profilerOutputs.map(item =>
    item.cycle == null ? item.name : `Cycle ${item.cycle} · ${item.name}`);
  const unique = new Set(), repeated = new Set();
  for (const label of labels) {
    if (unique.has(label)) repeated.add(label);
    unique.add(label);
  }
  profilerOutputs.forEach((item, i) => {
    let label = labels[i];
    if (repeated.has(label)) label += " (" + item.sourcePath + ")";
    if (item.missing) label += " · missing file";
    const option = new Option(label, String(i));
    option.disabled = Boolean(item.missing);
    outputPicker.add(option);
  });
  const members = sources.filter(
    (s) => s.kind === "trace" || s.kind === "auxiliary",
  );
  const groups = [];
  if (members.length > 1) {
    groups.push({
      kind: "global",
      name: "all-ranks.tar",
      title: "All ranks · original traces",
      members,
    });
    const cyclesByRank = new Map();
    const acrossNodes = new Map();
    for (const source of members) {
      if (source.rank == null) continue;
      const key = JSON.stringify([source.node, source.rank]);
      if (!cyclesByRank.has(key)) cyclesByRank.set(key, []);
      cyclesByRank.get(key).push(source);
      if (!acrossNodes.has(source.rank)) acrossNodes.set(source.rank, []);
      acrossNodes.get(source.rank).push(source);
    }
    for (const [rank, sources] of acrossNodes) {
      if (new Set(sources.map(s => s.node)).size > 1) {
        groups.push({kind: "rank", rank, members: sources, name: "rank-traces.tar",
          title: rank + " · all nodes"});
      }
    }
    for (const cycles of cyclesByRank.values()) {
      if (cycles.length < 2) continue;
      const { rank, node } = cycles[0];
      groups.push({
        kind: "cycles",
        rank,
        node,
        name: "rank-cycles.tar",
        title: rank + " · all cycles",
        members: cycles,
      });
    }
    for (const node of new Set(members.map((s) => s.node).filter(Boolean))) {
      const local = members.filter((s) => s.node === node);
      if (local.length > 1)
        groups.push({
          kind: "node",
          node,
          name: "node-traces.tar",
          title: node + " · all ranks",
          members: local,
        });
    }
  }
  originals = [...groups, ...sources];
  nativeSources.replaceChildren();
  const seen = new Set(), duplicates = new Set();
  for (const source of originals) {
    if (seen.has(source.title)) duplicates.add(source.title);
    seen.add(source.title);
  }
  for (let i = 0; i < originals.length; i++) {
    const src = originals[i];
    if (src.kind === "unavailable") continue;
    const option = document.createElement("option");
    option.value = String(i);
    const context = duplicates.has(src.title)
      ? [src.node, src.sourcePath].filter(Boolean).join(" / ")
      : "";
    option.textContent = context ? src.title + " (" + context + ")" : src.title;
    nativeSources.append(option);
  }
  document.getElementById("rawView").hidden = !nativeSources.length || offlineReport;
  nativeSources.hidden = !nativeSources.length;
  saveOriginal.hidden = nativeSources.hidden || members.every(s=>s.derived);
  if (offlineReport) nativeSources.parentElement.hidden = saveOriginal.hidden || nativeSources.length < 2;
}
function fileOriginal(file) {
  return { name: file.name, title: file.name, file, kind: "trace" };
}
async function originalBlob(src) {
  if (src.members) return traceArchive(src.members);
  if (src.file) return src.file;
  const parts = [];
  for (let i = 0; i < src.payload.length; i += 65536) {
    const binary = atob(src.payload.slice(i, i + 65536));
    parts.push(Uint8Array.from(binary, (ch) => ch.charCodeAt(0)));
  }
  const blob = new Blob(parts);
  return src.compress_attachment
    ? new Response(
        blob.stream().pipeThrough(new DecompressionStream("gzip")),
      ).blob()
    : blob;
}
function rawSourcesIn(html) {
  const hit =
    /<script id="raw-sources" type="application\/json">([\s\S]*?)<\/script>/i.exec(
      html,
    );
  return hit ? JSON.parse(hit[1]) : [];
}
async function postOriginal(frame, origin, src, generation) {
  if (!src) return;
  const blob = await originalBlob(src);
  if (nativeGeneration !== generation || nativeFrame !== frame) return;
  const win = frame.contentWindow;
  if (typeof win.serveutilOpenFile === "function") {
    // The native FILE importer streams large Blobs and enables trace downloads.
    await win.serveutilOpenFile(timelineFile(win, blob, src));
    if (nativeGeneration === generation) nativeStatus.textContent = "";
    return;
  }
  const options = {title:src.title,fileName:src.name,keepApiOpen:true,shareable:false,downloadable:true};
  // Multi-rank captures can exceed the size of one JavaScript ArrayBuffer.
  // The upstream streaming API reads progressively and keeps original downloads separate.
  if (blob.size > 32 * 1024 * 1024) {
    const stream = blob.stream();
    try {
      frame.contentWindow.postMessage({perfetto:{...options,stream,bytesTotal:blob.size}},origin,[stream]);
      nativeStatus.textContent = "";
      return;
    } catch (err) {
      if (err.name !== "DataCloneError") throw err;
    }
  }
  const buffer = await blob.arrayBuffer();
  if (nativeGeneration !== generation || nativeFrame !== frame) return;
  frame.contentWindow.postMessage({perfetto:{...options,buffer}},origin,[buffer]);
  nativeStatus.textContent = "";

}
window.addEventListener("message", (e) => {
  if (
    !nativeFrame ||
    e.source !== nativeFrame.contentWindow ||
    e.origin !== nativeOrigin ||
    e.data !== "PONG" ||
    !pendingSource
  )
    return;
  const { src, generation } = pendingSource;
  pendingSource = undefined;
  postOriginal(nativeFrame, nativeOrigin, src, generation).catch(
    (err) => (nativeStatus.textContent = err.message),
  );
});
async function openNative(preferredRank = true) {
  const generation = ++nativeGeneration;
  nativeFrame?.remove();
  nativeFrame = undefined;
  pendingSource = undefined;

  nativePanel.hidden = false;
  document.body.classList.add("full-trace");
  fitTimeline();
  const selected = document.getElementById("rank")?.value;
  if (preferredRank && selected) {
    const i = originals.findIndex(
      (r) =>
        r.rank === selected &&
        (r.kind === "rank" || r.kind === "cycles" || r.kind === "trace" || r.kind === "auxiliary") &&
        (!document.getElementById("node")?.value ||
          r.node === document.getElementById("node").value),
    );
    if (i >= 0) nativeSources.value = String(i);
  } else if (preferredRank && document.getElementById("node")?.value) {
    const node = document.getElementById("node").value;
    const i = originals.findIndex(
      (s) => s.node === node && (s.kind === "node" || s.kind === "trace" || s.kind === "auxiliary"),
    );
    if (i >= 0) nativeSources.value = String(i);
  } else if (preferredRank) {
    const all = originals.findIndex((r) => r.kind === "global");
    if (all >= 0) nativeSources.value = String(all);
  }
  const src =
    originals[Number(nativeSources.value)]?.kind === "unavailable"
      ? undefined
      : originals[Number(nativeSources.value)];
  showCaptureIssue((src?.members || [src]).map(sourceTrace).filter(Boolean));
  document.getElementById("rawClockNote").textContent = src?.members?.some(
    (s) => s.epoch == null,
  )
    ? "Independent clocks. Cross-worker time differences require clock calibration."
    : "";
  let base;
  if (!embeddedRuntime && location.protocol !== "file:") {
    const local = new URL("perfetto/", location.href);
    try {
      const response = await fetch(new URL("manifest.json", local));
      if (
        response.ok &&
        (await response.json()).resources?.["trace_processor.wasm"]
      )
        base = local;
    } catch (_) {
      /* Standalone reports can be opened with the local viewer. */
    }
  }
  if (generation !== nativeGeneration) return;
  if (!base && !embeddedRuntime) {
    if (report) {
      closeNative();
      document.getElementById("summary").textContent += " · Open with serveutil view to use the complete timeline.";
      return;
    }
    nativeStatus.textContent =
      "Open this report with serveutil view or the desktop app to read original tracks.";
    return;
  }
  nativeStatus.textContent = src
    ? "Opening " + src.title + "…"
    : "This report has no original trace attached. Import the original trace file here.";
  // Each iframe owns its plugin DOM and its renderer's cached element state.
  const controls = document.getElementById("servingControls");
  controls?.replaceWith(controls.cloneNode(false));
  const frame = document.createElement("iframe");
  frame.title = "ServeUtil trace timeline";
  frame.allow = "fullscreen";
  // File drops inside the timeline do not bubble to the outer document.
  frame.addEventListener("load", () => {
    if (frame.contentDocument) {
      enableTraceDrop(frame.contentDocument);
      frame.contentDocument.addEventListener("keydown", openTraceShortcut, true);
    }
  });
  if (embeddedRuntime) {
    frame.addEventListener("load", () => {
      startPackagedTimeline(frame, src, generation).catch(err => offlineTimelineFailed(generation, err.message));
    }, {once:true});
    frame.srcdoc = `<!doctype html><html><head><meta charset="utf-8"><base href="about:srcdoc">
      <meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src blob: 'wasm-unsafe-eval'; worker-src blob:; connect-src blob: data:; style-src blob: 'unsafe-inline'; img-src blob: data:; font-src blob:; frame-src blob:"></head><body></body></html>`;
  } else {
    frame.src = base.href + "#!/?mode=embedded&enablePlugins=org.serveutil.Inference";
  }
  document.getElementById("nativeFrame").append(frame);
  nativeFrame = frame;
  if (embeddedRuntime) return;
  nativeOrigin = base.origin;
  pendingSource = src ? { src, generation } : undefined;
  const deadline = Date.now() + 90000;
  const timer = setInterval(() => {
    if (generation !== nativeGeneration || !pendingSource) {
      clearInterval(timer);
      return;
    }
    if (Date.now() > deadline) {
      clearInterval(timer);
      pendingSource = undefined;
      nativeStatus.textContent =
        "Perfetto did not start. Reopen the workspace or save the original file.";
      return;
    }
    frame.contentWindow.postMessage("PING", nativeOrigin);
  }, 200);
}

function closeNative() {
  ++nativeGeneration;
  pendingSource = undefined;
  nativeFrame?.remove();
  nativeFrame = undefined;
  nativePanel.hidden = true;
  document.body.classList.remove("full-trace");
}
nativeSources.onchange = () => {
  const src=originals[Number(nativeSources.value)];
  if (report && src) {
    $("node").value=src.node || "";
    repopulateRanks();
    $("rank").value=["trace","variant","export","cycles","rank","auxiliary"].includes(src.kind) ? src.rank ?? "" : "";
    updateIntervals(); refresh();
  }
  if (!offlineReport) openNative(false);
};
async function downloadOriginal(src) {
  const url = URL.createObjectURL(await originalBlob(src));
  const link = document.createElement("a");
  link.href = url;
  link.download = src.name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 30000);
}
saveOriginal.onclick = () => {
  const src = originals[Number(nativeSources.value)];
  if (src) return downloadOriginal(src);
};
outputPicker.onchange = () => {
  const index = outputPicker.value;
  outputPicker.value = "";
  if (index !== "") return downloadOriginal(profilerOutputs[Number(index)]);
};
// Standard ustar archive understood by upstream Trace Processor. The trace files
// retain the original uncompressed data. The manifest supplies identity and clocks.
function tarHeader(name, size) {
  const header = new Uint8Array(512),
    enc = new TextEncoder();
  const field = (pos, text) => header.set(enc.encode(text), pos);
  const oct = (v, width) => v.toString(8).padStart(width - 1, "0") + "\0";
  field(0, name);
  field(100, oct(420, 8));
  field(108, oct(0, 8));
  field(116, oct(0, 8));
  if (size > 0o77777777777)
    throw Error("Trace exceeds the ustar member size limit.");
  field(124, oct(size, 12));
  field(136, oct(0, 12));
  field(148, "        ");
  field(156, "0");
  field(257, "ustar\0");
  field(263, "00");
  field(
    148,
    header
      .reduce((sum, x) => sum + x, 0)
      .toString(8)
      .padStart(6, "0") + "\0 ",
  );
  return header;
}
function clockAnchor(members) {
  return members.reduce((anchor, source) =>
    source.epoch != null && (!anchor || BigInt(source.epoch) < BigInt(anchor.epoch))
      ? source : anchor, undefined);
}
async function traceArchive(members) {
  const parts = [],
    files = [],
    names = new Map(),
    machines = new Set();
  const add = (name, blob) =>
    parts.push(
      tarHeader(name, blob.size),
      blob,
      new Uint8Array((512 - (blob.size % 512)) % 512),
    );
  const anchor = clockAnchor(members);
  // Trace Processor applies clock and machine overrides to trace members.
  // An additional gzip envelope makes a member a nested archive upstream.
  const contents = new Map();
  for (const [i, s] of members.entries()) {
    let blob = await originalBlob(s);
    const magic = new Uint8Array(await blob.slice(0, 2).arrayBuffer());
    let name = s.name;
    if (magic[0] === 0x1f && magic[1] === 0x8b) {
      blob = await new Response(
        blob.stream().pipeThrough(new DecompressionStream("gzip")),
      ).blob();
      name = name.replace(/\.gz$/i, "");
    }
    contents.set(s, blob);
    names.set(
      s,
      "worker-" + i + "-" + name.replace(/[^a-zA-Z0-9._-]/g, "_").slice(-72),
    );
  }
  for (const [i, s] of members.entries()) {
    const path = names.get(s);
    let machine =
      [s.node, s.rank].filter((x) => x != null).join(" / ") ||
      "source " + (i + 1);
    if (machines.has(machine)) machine += " · " + (i + 1);
    machines.add(machine);
    const entry = { path, machine: { name: machine } };
    if (s.epoch != null && s !== anchor) {
      const offset = BigInt(s.epoch) - BigInt(anchor.epoch);
      if (offset > BigInt(Number.MAX_SAFE_INTEGER))
        throw Error(
          "Clock offset exceeds exact browser precision. Open the originals individually.",
        );
      entry.clocks = {
        sync_to: { file: names.get(anchor) },
        offset_ns: Number(offset),
      };
    }
    files.push(entry);
    add(path, contents.get(s));
  }
  add(
    "perfetto_manifest.json",
    new Blob([JSON.stringify({ perfetto_manifest: { version: 1, files } })]),
  );
  parts.push(new Uint8Array(1024));
  return new Blob(parts, { type: "application/x-tar" });
}

// A portable report can lack the source file. Reconstruct only the tracks that
// it contains, retaining each worker, process/thread and stream in the same renderer.
function reportSources(data) {
  return data.traces.map(t => {
    const records = [], seen = new Set();
    for (const e of t.events) {
      const domain = domainOf(e), pid = domain + " " + e.device, tid=e.lane || "0";
      if (!seen.has(pid)) {
        records.push({ph:"M",name:"process_name",pid,tid:0,args:{name:pid}});
        seen.add(pid);
      }
      const key=JSON.stringify([pid,tid]);
      if (!seen.has(key)) {
        records.push({ph:"M",name:"thread_name",pid,tid,args:{name:(domain==="GPU"?"stream ":"thread ")+tid}});
        seen.add(key);
      }
      records.push({ph:"X",pid,tid,ts:e.ts,dur:e.dur,name:e.original || e.name,cat:e.kind,
        args:{...e.args,...e.collective,...e.copy,...e.gemm}});
    }
    for (const c of t.counters) for (const [ts,value] of c.points)
      records.push({ph:"C",pid:c.device,tid:c.lane,ts,name:c.name,args:{value}});
    const file=new File([JSON.stringify({traceEvents:records})],"report-tracks.json",{type:"application/json"});
    return {kind:"trace",derived:true,trace:t,file,rank:t.rank,node:t.node,
      epoch:data.aligned?"0":undefined, name:file.name,title:rankLabel(t.rank)+" · "+uiText("Report tracks")};
  });
}
const microsecondsToNs = value => BigInt(Math.round(value * 1000));
function sourceTrace(source) {
  if (!source || !report || !["trace","variant","export"].includes(source.kind)) return;
  return source.trace || report.traces.find(t =>
    (source.rank == null || t.rank === source.rank) && t.node == source.node &&
    (source.sourcePath && t.source_path ? t.source_path === source.sourcePath : t.file === source.name)
  ) || (report.traces.length === 1 ? report.traces[0] : undefined);
}
function sourceOffsetNs(source) {
  if (source?.derived) return 0n;
  const t = sourceTrace(source);
  if (!t) return;
  const origin = microsecondsToNs(t.rank_origin_us || 0);
  if (source.kind === "export") {
    if (source.rawEpoch != null && t.rank_origin_unix_ns != null)
      return BigInt(t.rank_origin_unix_ns) - origin - BigInt(source.rawEpoch);
    return;
  }
  if (source.kind === "variant") {
    if (t.rank_origin_unix_ns != null) return BigInt(t.rank_origin_unix_ns) - origin;
    return;
  }
  if (Number.isFinite(t.raw_begin)) return microsecondsToNs(t.raw_begin) - origin;
  if (source.epoch != null && report.time_origin_unix_ns != null && report.aligned)
    return BigInt(report.time_origin_unix_ns) - BigInt(source.epoch);
}
function nativeOffset() {
  const src=originals[Number(nativeSources.value)];
  if (!src?.members) return sourceOffsetNs(src);
  const anchor=clockAnchor(src.members);
  if (!anchor) return;
  if (anchor.derived) return 0n;
  if (report?.aligned && report.time_origin_unix_ns != null)
    return BigInt(report.time_origin_unix_ns)-BigInt(anchor.epoch);
}
function nativeWindow(start,end) {
  const offset=nativeOffset(), api=nativeFrame?.contentWindow?.serveutilTimeline;
  if (api && offset != null) api.go(microsecondsToNs(start)+offset,microsecondsToNs(end)+offset);
}
window.addEventListener("serveutil-area", e => {
  if (!report || nativePanel.hidden) return;
  const offset=nativeOffset(), area=e.detail;
  if (offset == null) return;
  selection=area ? {type:"area",start:Number(BigInt(area.start)-offset)/1000,end:Number(BigInt(area.end)-offset)/1000,tracks:new Set()} : null;
  refresh();
});

window.addEventListener("serveutil-viewport", e => {
  if (!report || nativePanel.hidden) return;
  const offset=nativeOffset();
  if (offset == null) return;
  const [a,b]=e.detail.map(ns=>Number(BigInt(ns)-offset)/1000);
  if (Math.abs(windowStart-a)<0.01 && Math.abs(windowEnd-b)<0.01) return;
  [windowStart,windowEnd]=[a,b];
  const current=$("interval").value, active=current && stages[Number(current)]?.e;
  const all=a <= bounds[0]+0.01 && b >= bounds[1]-0.01;
  if (!active || Math.abs(active.ts-a)>0.01 || Math.abs(active.ts+active.dur-b)>0.01)
    $("interval").value=all ? "" : "custom";
  refresh();
});

// Called by the same-origin timeline component after Trace Processor has loaded the
// originals. Resource tables never participate in native PID/TID or flow ID assignment.
window.serveutilMeasurements = () => {
  if (!report) return [];
  const offset=nativeOffset();
  if (offset == null) return [];
  const src=originals[Number(nativeSources.value)], members=src.members || [src];
  const matched=new Set();
  for (const source of members) {
    const t=sourceTrace(source);
    if (t) matched.add(t);
  }
  const traces=[...matched];
  const curves=traces.flatMap(t=>t.curves || []);
  const hardware=report.hardware.filter(c=>src.kind==="global" || hardwareInTraces(c,traces));
  curves.push(...hardware);
  const result=curves.filter(c=>c.points.length).map(c=>({
    name:c.label || c.name+" · "+deviceLabel(c), unit:c.unit, source:c.source,
    baseline:c.baseline?.value, category:c.unit==="GB/s" ? "bandwidth" : "compute",
    points:c.points.map(([end,value,start])=>[
      microsecondsToNs(start??end)+offset,microsecondsToNs(end)+offset,value]),
  }));
  const findings=(report.findings||[]).filter(f=>findingInTraces(f,traces,hardware));
  if (findings.length) result.push({name:"Optimization opportunities",category:"findings",
    points:findings.map(f=>[microsecondsToNs(f.ts)+offset,microsecondsToNs(f.ts+f.dur)+offset,null,f.name,f.reason])});
  return result;
};
