"use strict";
const $ = (id) => document.getElementById(id);
const canvas = $("chart"),
  ctx = canvas.getContext("2d");
const color = {
  stage: "#385775",
  compute: "#087e81",
  communication: "#8458b3",
  copy: "#4283ab",
  operator: "#64779c",
  runtime: "#8c604d",
  python: "#576f55",
  signal: "#bb632e",
  counter: "#268b73",
};
let report,
  rows = [],
  stages = [],
  items = [],
  windowStart = 0,
  windowEnd = 1,
  bounds = [0, 1],
  drag = null,
  selection = null,
  targets = [],
  links = [],
  eventLinks = new WeakMap(),
  chosenLink = null,
  titleWidth = 200;
const fmt = (us) =>
  Math.abs(us) >= 1e6
    ? (us / 1e6).toFixed(2) + " s"
    : Math.abs(us) >= 1000
      ? (us / 1000).toFixed(2) + " ms"
      : us.toFixed(1) + " µs";
function option(select, value, label) {
  const o = document.createElement("option");
  o.value = value;
  o.textContent = label;
  select.append(o);
}
function rankLabel(rank) {
  const t = report?.traces.find((t) => t.rank === rank);
  if (!t?.node) return "Rank " + (t?.global_rank ?? rank);
  const parts = rank.split("/");
  return (
    (new Set(report.traces.map((t) => t.node)).size > 1 ? t.node + " / " : "") +
    (t.role && t.role !== "worker" ? t.role + " / " : "") +
    "Rank " +
    (t.global_rank ?? parts.at(-1))
  );
}
function displayName(event) {
  return $("names").value === "original"
    ? event.original || event.name
    : event.name;
}
function measure(value) {
  if (!Number.isFinite(value)) return "—";
  if (value === 0) return "0";
  if (Math.abs(value) < 0.001) return value.toExponential(2);
  return Number(value.toPrecision(3)).toLocaleString("en-US", {
    maximumSignificantDigits: 3,
  });
}
function rateLabel(value, unit) {
  if (unit === "GB/s" && value > 0 && value < 1) {
    if (value >= 0.001) return measure(value * 1000) + " MB/s";
    if (value >= 0.000001) return measure(value * 1000000) + " kB/s";
    return measure(value * 1e9) + " B/s";
  }
  return measure(value) + (unit ? " " + unit : "");
}
function visibleTrace(t) {
  return (
    (!$("node").value || t.node === $("node").value) &&
    (!$("rank").value || t.rank === $("rank").value)
  );
}
function hardwareInTraces(series, traces) {
  return traces.some(trace =>
    (series.node ?? null) === (trace.node ?? null) &&
    (!/^(GPU|MIG)-/.test(series.device) || !trace.devices?.length ||
      trace.devices.includes(series.device))
  );
}
function findingInTraces(finding, traces, hardware) {
  if (finding.scope && finding.metric)
    return hardware.some(series =>
      (series.node ?? null) === (finding.node ?? null) &&
      series.device === finding.device && series.name === finding.metric &&
      series.source === finding.source
    );
  return traces.some(trace => trace.rank === finding.rank &&
    (!finding.node || trace.node === finding.node));
}
function repopulateRanks() {
  const previous = $("rank").value;
  $("rank").replaceChildren();
  option($("rank"), "", "All ranks");
  const ranks = new Set(
    report.traces
      .filter((t) => !$("node").value || t.node === $("node").value)
      .map((t) => t.rank),
  );
  for (const rank of ranks) option($("rank"), rank, rankLabel(rank));
  if (ranks.has(previous)) $("rank").value = previous;
}
function updateIntervals() {
  const previous = $("interval").value;
  $("interval").replaceChildren();
  option($("interval"), "", "Full capture");
  option($("interval"), "custom", "Custom range");
  $("interval").lastChild.disabled = true;
  const selectedRanks = new Set(
    report.traces.filter(visibleTrace).map((t) => t.rank),
  );
  const available = stages
    .map((s, i) => ({ ...s, i }))
    .filter((s) => selectedRanks.has(s.rank));
  const preferred = available.filter((s) =>
    /prefill|extend|decode|step|forward/i.test(s.e.name),
  );
  for (const s of (preferred.length ? preferred : available).slice(0, 1000))
    option(
      $("interval"),
      String(s.i),
      rankLabel(s.rank) +
        " · " +
        domainOf(s.e) + " · " + short(displayName(s.e), 44) +
        " · " +
        fmt(s.e.ts),
    );
  const active = previous && stages[Number(previous)];
  if (active && active.e.ts === windowStart && Math.abs(active.e.ts + active.e.dur - windowEnd) < 1e-8 &&
      Array.from($("interval").options).some(o => o.value === previous)) $("interval").value = previous;
  else $("interval").value = windowStart === bounds[0] && windowEnd === bounds[1] ? "" : "custom";
}
function selectedClock(us) {
  const trace = report.traces.find((t) => t.rank === $("rank").value);
  const local = $("clock").value === "local_utc";
  const epoch = local ? trace?.rank_origin_unix_ns : report.time_origin_unix_ns;
  if ((local || $("clock").value === "utc") && epoch) {
    const elapsed = us - (local ? trace.rank_origin_us : 0);
    const ns = BigInt(epoch) + BigInt(Math.round(elapsed * 1000));
    const iso = new Date(Number(ns / 1000000n)).toISOString();
    return (
      iso.slice(11, 19) +
      "." +
      String(ns % 1000000000n)
        .padStart(9, "0")
        .slice(0, 6)
    );
  }
  return fmt(
    us -
      ($("clock").value === "rank" && trace ? (trace.rank_origin_us ?? 0) : 0),
  );
}
function short(text, n) {
  return text.length <= n ? text : text.slice(0, n - 1) + "…";
}
function details(title, data, reveal = true) {
  if (reveal) {
    $("inspector").hidden = false;
    document.body.classList.add("inspecting");
  }
  const root = $("details"),
    head = document.createElement("strong"),
    list = document.createElement("dl");
  root.replaceChildren(head, list);
  root.scrollTop = 0;
  head.textContent = title;
  for (const [k, v] of Object.entries(data)) {
    if (v == null) continue;
    const dt = document.createElement("dt"),
      dd = document.createElement("dd");
    dt.textContent = k;
    dd.textContent = typeof v === "object" ? JSON.stringify(v) : String(v);
    list.append(dt, dd);
  }
}
function domainOf(e) {
  return e.domain || (["communication", "compute", "copy"].includes(e.kind) ? "GPU" : "CPU");
}
function depthOf(events) {
  const stacks = new Map();
  function push(e, key, depth, leaf) {
    if (!stacks.has(key)) stacks.set(key, []);
    const stack = stacks.get(key);
    while (stack.length && (stack.at(-1).ts + stack.at(-1).dur < e.ts + e.dur ||
           stack.at(-1).ts + stack.at(-1).dur <= e.ts)) stack.pop();
    if (stack.length) stack.at(-1)[leaf] = false;
    e[depth] = stack.length + 1;
    e[leaf] = true;
    stack.push(e);
  }
  for (const e of [...events].sort((a,b) => a.ts - b.ts || b.dur - a.dur)) {
    const key = JSON.stringify([domainOf(e), e.device, e.lane]);
    push(e, key, "depth", "leaf");
    push(e, e.kind + key, "kindDepth", "kindLeaf");
  }
}
function operationCurves(trace) {
  const result = new Map();
  function add(e, name, unit, value, duration, source, ref) {
    if (!Number.isFinite(value) || !(duration > 0)) return;
    const key = JSON.stringify([name, e.device, e.lane]);
    if (!result.has(key)) result.set(key, {name, unit, device:e.device, source,
      baseline:ref, kind:"counter", operation:true, points:[],
      label:name + " · " + rankLabel(trace.rank) + " · GPU " + e.device + " / stream " + e.lane});
    result.get(key).points.push([e.ts + duration, value, e.ts]);
  }
  for (const e of trace.events) {
    if (e.gemm) {
      const g = e.gemm, unit = g.rate_unit || "TFLOP/s";
      add(e, "GEMM · " + g.dtype, unit, (g.operations ?? g.flops) / (e.dur * 1e6),
        e.dur, "Dense matrix operations from recorded shapes / GPU kernel duration", g.reference);
    }
    if (e.copy) add(e, "Memcpy · " + e.copy.direction, "GB/s", e.copy.GB_s, e.dur,
      "Payload bytes / GPU copy duration", e.copy.reference);
    const op = e.collective;
    if (op && !op.part_of_operation) add(e, "NCCL · " + op.op, "GB/s", op.algorithm_GB_s,
      op.duration_us, "Logical payload bytes / GPU collective duration");
  }
  for (const curve of result.values()) curve.points.sort((a,b) => a[0] - b[0]);
  return [...result.values()];
}
function showCaptureIssue(traces) {
  const button = $("captureIssue");
  const issues = new Map();
  function add(label, reason) {
    if (!reason) return;
    if (!issues.has(label)) issues.set(label, new Set());
    issues.get(label).add(reason);
  }
  if (report?.status === "failed")
    add("Incomplete capture", report.error || "Recording stopped early.");
  for (const error of report?.collection_errors || []) add("Collection error", error);
  for (const src of originals) {
    if (src.kind === "unavailable" && src.reason)
      add("Unavailable trace", src.sourcePath + " · " + uiText(src.reason));
  }
  for (const warning of report?.export_warnings || [])
    add("Trace export failed", warning.file + " · " + warning.error);
  add("Calibration failed", report?.calibration_error);
  for (const t of traces) {
    const source = rankLabel(t.rank) + " · " + t.file + " · ";
    if (t.parse_error) add("Unreadable trace", source + t.parse_error);
    if (t.device_activity_unavailable) add("Missing GPU activity", source + t.device_activity_unavailable);
  }
  button.hidden = !issues.size;
  button.onclick = null;
  if (!issues.size) return;
  const [first] = issues.keys();
  button.textContent = first;
  button.onclick = () => details(uiText(first),
    Object.fromEntries([...issues].map(([label, reasons]) => [uiText(label), [...reasons].join("\n")])));
}
function load(data) {
  if (data?.schema !== "serveutil.report/1")
    throw Error("Choose a ServeUtil report (.html or report JSON).");
  report = data;
  if (data.aligned) {
    // Older standalone reports store worker clocks in the compressed report
    // payload, while their original attachments carry only the source path.
    for (const source of originals) {
      if (source.kind === "trace" && source.epoch == null)
        source.epoch = sourceTrace(source)?.source_epoch_ns;
    }
  }
  resetSelection();
  for (const t of data.traces) {
    if (
      !t.rank_origin_unix_ns &&
      /^[0-9]+$/.test(t.raw_epoch) &&
      Number.isFinite(t.raw_begin)
    ) {
      t.rank_origin_unix_ns = String(
        BigInt(t.raw_epoch) + BigInt(Math.round(t.raw_begin * 1000)),
      );
      t.rank_origin_us ??= 0;
      if (!data.time_origin_unix_ns && data.traces.length === 1)
        data.time_origin_unix_ns = t.rank_origin_unix_ns;
    }
  }
  chosenLink = null;
  $("node").replaceChildren();
  option($("node"), "", "All nodes");
  const nodes = [...new Set(data.traces.map((t) => t.node).filter(Boolean))];
  for (const node of nodes) option($("node"), node, node);
  $("nodeControl").hidden = !nodes.length;
  $("clock").replaceChildren();
  option(
    $("clock"),
    "capture",
    data.aligned ? "Capture elapsed" : "Independent origins",
  );
  option($("clock"), "rank", "Rank elapsed");
  if (data.time_origin_unix_ns) option($("clock"), "utc", "UTC");
  else if (data.traces.some((t) => t.rank_origin_unix_ns))
    option($("clock"), "local_utc", "Rank-local UTC");
  $("scale").value = "native";
  $("names").value = "short";
  document.body.classList.remove("empty");
  $("view").value = "hierarchy";
  currentView = $("view").value;
  let lo = Infinity,
    hi = -Infinity;
  stages = [];
  $("rank").replaceChildren();
  option($("rank"), "", "All ranks");
  const depths = new Set();
  for (const t of data.traces) {
    depthOf(t.events);
    t.curves = operationCurves(t);
    t.hasPhases = t.events.some(
      (e) =>
        e.kind === "stage" &&
        /^(Prefill|Decode|Mixed batch|Extend)(?: step|$)/i.test(e.name),
    );
    for (const e of t.events) {
      depths.add(e.depth);
      depths.add(e.kindDepth);
      lo = Math.min(lo, e.ts);
      hi = Math.max(hi, e.ts + e.dur);
      if (e.kind === "stage") stages.push({ e, rank: t.rank });
    }
    for (const c of t.counters) {
      for (const p of c.points) {
        lo = Math.min(lo, p[0]);
        hi = Math.max(hi, p[0]);
      }
    }
  }
  $("depth").replaceChildren();
  option($("depth"), "top", "Levels 1–2");
  for (const d of [...depths].sort((a, b) => a - b))
    option($("depth"), String(d), "Level " + d);
  option($("depth"), "leaf", "Leaf only");
  option($("depth"), "all", "All levels");
  $("depth").value = "all";
  repopulateRanks();
  links = buildLinks(data);
  eventLinks = new WeakMap();
  for (const link of links) {
    if (link.transfer) eventLinks.set(link.transfer, link);
    for (const end of link.ends) if (end.event) eventLinks.set(end.event, link);
  }
  for (const transfer of data.transfers || []) {
    for (const time of [transfer.ts, transfer.ts + transfer.dur, transfer.receive_us, transfer.decode_us]) {
      if (Number.isFinite(time)) {
        lo = Math.min(lo, time);
        hi = Math.max(hi, time);
      }
    }
  }
  if (!Number.isFinite(lo))
    for (const series of data.hardware)
      for (const [end, , start] of series.points) {
        lo = Math.min(lo, start ?? end);
        hi = Math.max(hi, end);
      }
  bounds = Number.isFinite(lo) ? [lo, Math.max(hi, lo + 1)] : [0, 1];
  [windowStart, windowEnd] = bounds;
  updateIntervals();
  $("title").textContent = data.engine + " timeline";
  $("summary").textContent =
    data.traces.length +
    " trace(s) · " +
    fmt(bounds[1] - bounds[0]) +
    " · " +
    (data.aligned ? "capture time" : "independent trace origins");
  if (Object.keys(data.timing || {}).length > 1) {
    const worst = Math.max(
      ...Object.values(data.timing).map((x) => x.max_error_us),
    );
    $("summary").textContent +=
      " · Clock uncertainty up to ±" + fmt(worst) + " per host";
  }
  showCaptureIssue(data.traces);
  $("png").disabled = false;
  refresh();
  if (!originals.some(s=>s.kind==="trace" || s.kind==="auxiliary")) {
    $("summary").textContent += " · " + uiText("Report tracks only. Open the original trace for the full recording.");
    setOriginals([...reportSources(data), ...profilerOutputs]);
  }
  if (!$("rawView").hidden) openNative();
  else $("legacyView").hidden = false;
}
function refresh() {
  if (!report) return;
  const groups = new Map(),
    mode = $("view").value,
    rank = $("rank").value,
    depth = $("depth").value;
  $("depthControl").hidden = !["hierarchy", "operator", "stage"].includes(mode);
  const matchesDepth = (level, leaf) =>
    depth === "all" ||
    (depth === "leaf"
      ? leaf
      : depth === "top"
        ? level <= 2
        : level === Number(depth));
  function row(key, label, kind) {
    if (!groups.has(key)) groups.set(key, { label, kind, events: [] });
    return groups.get(key);
  }
  for (const t of report.traces) {
    if (!visibleTrace(t)) continue;
    for (const e of t.events) {
      const k = e.kind;
      if (mode === "hardware") continue;
      if (mode === "overview" && (["python", "runtime"].includes(k) ||
          (k === "operator" && e.kindDepth > 1) ||
          (k === "stage" && (t.hasPhases ? !/^(Prefill|Decode|Mixed batch|Extend)(?: step|$)/i.test(e.name) : e.kindDepth > 2)))) continue;
      if (mode === "hierarchy" && !matchesDepth(e.depth, e.leaf)) continue;
      if (
        mode === "kernel" &&
        !["communication", "compute", "copy"].includes(k)
      )
        continue;
      if (mode === "stage" && (k !== "stage" || !matchesDepth(e.kindDepth, e.kindLeaf))) continue;
      if (mode === "communication" && k !== "communication") continue;
      if (mode === "operator" && (k !== "operator" || !matchesDepth(e.kindDepth, e.kindLeaf)))
        continue;
      const domain = domainOf(e);
      const lane = domain === "CPU" ? "CPU " + e.device + " / thread " + e.lane : "GPU " + e.device + " / stream " + e.lane;
      let group;
      if (mode === "hierarchy") group = lane + " · L" + e.depth;
      else if (mode === "overview" && k !== "operator") group = k === "stage" ? k + " · " + domain : k;
      else group = k + " · " + lane + (["operator", "stage"].includes(k) ? " · L" + e.kindDepth : "");
      const track = row(t.rank + "/" + group, rankLabel(t.rank) + " · " + group, k);
      track.events.push(e);
      if (mode === "hierarchy") {
        track.laneGroup = rankLabel(t.rank) + " · " + lane;
        track.depth = e.depth;
      }
    }
    if (["hierarchy", "overview", "hardware", "kernel", "communication"].includes(mode)) {
      for (const curve of t.curves) {
        if (mode === "communication" && curve.unit !== "GB/s") continue;
        if (mode === "kernel" && curve.unit === "GB/s") continue;
        const key = "curve/" + t.rank + "/" + curve.label;
        const prior = groups.get(key);
        groups.set(key, prior ? {...curve, points:prior.points.concat(curve.points).sort((a,b) => a[0]-b[0])} : curve);
      }
    }
    if (["hierarchy","overview","hardware"].includes(mode))
      for (const c of t.counters) {
        const key = JSON.stringify([
          t.node,
          t.rank,
          c.device,
          c.lane,
          c.name,
          report.aligned ? null : t.file,
        ]);
        const existing = groups.get(key);
        if (existing) {
          existing.points = existing.points
            .concat(c.points)
            .sort((a, b) => a[0] - b[0]);
        } else {
          groups.set(key, {
            ...c,
            label: rankLabel(t.rank) + " · " + c.name,
            kind: "counter",
          });
        }
      }
  }
  const visibleTraces = report.traces.filter(visibleTrace);
  const hw = report.hardware.filter(c =>
    (!$("node").value || c.node === $("node").value) &&
    (!rank || hardwareInTraces(c, visibleTraces))
  );
  if (["hierarchy","overview", "hardware", "communication"].includes(mode))
    for (const c of hw) {
      if (mode === "communication" && !/^(rdma|netdev|nvlink|pcie)\./.test(c.metric)) continue;
      groups.set("hw/" + c.node + "/" + c.device + "/" + c.metric, {
        ...c,
        label: c.name + " · " + deviceLabel(c),
        kind: "counter",
      });
    }
  resources(hw, mode);
  const transfers = (report.transfers || []).filter(transferInScope);
  transferDetails(transfers);
  showLinks(mode);
  if (["hierarchy", "overview", "hardware", "kernel"].includes(mode)) computeResources(rank);
  if (mode === "hierarchy" || mode === "communication") collectiveResources(rank);
  if (transfers.length && ["hierarchy", "overview", "communication"].includes(mode))
    for (const t of transfers) {
      if (roleInScope(t.source_node, "prefill")) {
        const key = "kv/source/" + (t.source_node || "");
        const send = row(
          key,
          (t.source_node || "Prefill") + " · KV send",
          "communication",
        );
        send.events.push(t);
      }
      if (t.receive_us != null && roleInScope(t.destination_node, "decode")) {
        const key = "kv/receive/" + (t.destination_node || "");
        const receive = row(
          key,
          (t.destination_node || "Decode") + " · KV received",
          "communication",
        );
        receive.events.push({
          name: "KV received",
          ts: t.receive_us,
          dur: 0.001,
          transfer: t,
        });
      }
    }
  const scopedFindings = report.findings.filter(e => findingInTraces(e, visibleTraces, hw));
  items = scopedFindings.filter(e => e.ts < windowEnd && e.ts + e.dur > windowStart);
  if (items.length)
    groups.set("opportunities", {
      label: "Opportunities",
      kind: "signal",
      events: items,
    });
  rows = [...groups.values()];
  $("scaleControl").hidden = mode !== "hardware";
  if (mode === "hardware") {
    const calibrated = rows.filter(r => r.kind === "counter" && r.baseline?.value > 0);
    $("scale").options[1].disabled = !calibrated.length;
    if (!calibrated.length) $("scale").value = "native";
    if ($("scale").value === "baseline") rows = calibrated.map(r => ({
      ...r, unit:"%", recordedUnit:r.unit,
      points:r.points.map(([end,value,start]) => start == null ?
        [end,100*value/r.baseline.value] : [end,100*value/r.baseline.value,start]),
    }));
  }
  function curvePriority(r) {
    if (r.metric === "hbm.read" || r.metric === "hbm.write") return 0;
    if (/GEMM/.test(r.name)) return 1;
    if (/^(rdma|nvlink|pcie)\./.test(r.metric)) return 2;
    if (r.metric === "sm.active" || r.metric === "tensor.active") return 3;
    return 4;
  }
  if (mode === "hardware") rows.sort((a,b) =>
    (a.kind === "counter" ? curvePriority(a) : 5) - (b.kind === "counter" ? curvePriority(b) : 5));
  if (mode === "overview")
    rows.sort((a, b) => {
      const order = [
        "stage",
        "operator",
        "compute",
        "communication",
        "copy",
        "signal",
        "counter",
      ];
      return order.indexOf(a.kind) - order.indexOf(b.kind) ||
        (a.kind === "counter" ? curvePriority(a)-curvePriority(b) : 0);
    });
  if (mode === "hierarchy") rows.sort((a,b) =>
    (a.laneGroup || "￿").localeCompare(b.laneGroup || "￿", undefined, {numeric:true}) || a.depth - b.depth);
  $("issues").replaceChildren();
  const [from, to] = analysisInterval();
  const selectedItems = scopedFindings.filter(e => e.ts < to && e.ts + e.dur > from);
  $("issueCount").textContent = selectedItems.length;
  renderIssueGroups(selectedItems);
  if (!selectedItems.length)
    $("issues").textContent = "No matching opportunities in this interval.";
  draw();
}
function renderIssueGroups(findings) {
  const [startTime, endTime] = analysisInterval();
  const byType = new Map();
  const inWindow = (e) =>
    Math.min(endTime, e.ts + e.dur) - Math.max(startTime, e.ts);
  for (const e of [...findings].sort((a, b) => inWindow(b) - inWindow(a) || a.ts - b.ts)) {
    if (!byType.has(e.name)) byType.set(e.name, []);
    byType.get(e.name).push(e);
  }

  function issueButton(e) {
    const button = document.createElement("button");
    const time = document.createElement("small");
    button.className = "issue";
    button.textContent = e.name;
    const scope = e.metric ? [e.node, e.device, e.metric].filter(Boolean).join(" · ") : rankLabel(e.rank);
    time.textContent = scope + " · " + fmt(inWindow(e)) + " in selection";
    button.append(time);
    button.onclick = () => {
      selection = {type:"event", label:"Opportunities", event:e, start:e.ts, end:e.ts + e.dur};
      details(e.name, e);
      setWindow(e.ts - e.dur, e.ts + 2 * e.dur);
    };
    return button;
  }

  for (const events of byType.values()) {
    const root = $("issues");
    root.append(issueButton(events[0]));
    if (events.length === 1) continue;
    const more = document.createElement("details");
    more.className = "moreIssues";
    const summary = document.createElement("summary");
    summary.textContent = "Other intervals (" + (events.length - 1) + ")";
    more.append(summary);
    more.ontoggle = () => {
      if (!more.open || more.childElementCount > 1) return;
      for (const e of events.slice(1)) more.append(issueButton(e));
    };
    root.append(more);
  }
}
function deviceLabel(c) {
  const meta = c.node ? report.telemetry?.[c.node] : report.telemetry;
  const id = meta?.devices?.find((d) => d.uuid === c.device)?.index;
  return (
    (c.node ? c.node + " / " : "") +
    (id == null ? c.device : "GPU " + id)
  );
}
function resources(hw, mode) {
  const [startTime, endTime] = analysisInterval();
  const panel = $("rates"),
    root = $("metrics");
  root.replaceChildren();
  panel.hidden = !hw.length;
  for (const c of hw) {
    const primary = [
      "hbm.read",
      "hbm.write",
      "hbm.total_estimated",
      "tensor.active",
      "nvlink.tx",
      "pcie.tx",
      "rdma.tx",
      "netdev.tx",
    ];
    if (
      mode === "communication" &&
      !/^(nvlink|pcie|rdma|netdev)\./.test(c.metric)
    )
      continue;
    if (
      !["hardware", "communication"].includes(mode) &&
      (!["hierarchy","overview"].includes(mode) || !primary.includes(c.metric))
    )
      continue;
    let area = 0,
      covered = 0;
    for (const [end, value, start] of c.points) {
      const duration = Math.max(
        0,
        Math.min(end, endTime) - Math.max(start, startTime),
      );
      if (duration > 0) {
        area += duration * value;
        covered += duration;
      }
    }
    if (covered === 0) continue;
    const mean = area / covered,
      b = document.createElement("button"),
      label = document.createElement("small"),
      v = document.createElement("strong"),
      fraction = document.createElement("span");
    b.className = "metric";
    label.textContent = deviceLabel(c) + " · " + c.name;
    v.textContent = rateLabel(mean, c.unit);
    fraction.textContent = c.baseline
      ? measure((100 * mean) / c.baseline.value) + "% of reference"
      : "";
    b.append(label, v, fraction);
    b.onclick = () =>
      details(c.name, {
        Device: c.device,
        "Selection mean": mean,
        Unit: c.unit,
        "Covered time": fmt(covered),
        Source: c.source,
        "Measured reference": c.baseline,
        Scope: c.scope,
        "Time resolution":
          "Interval-weighted device samples; a short selection may share samples with adjoining work.",
      });
    root.append(b);
  }
  panel.hidden = !root.childElementCount;
}
function importedLinks(traces) {
  const unique = new Map(),
    groups = new Map(),
    linked = [];
  for (const t of traces)
    unique.set(t.global_rank, (unique.get(t.global_rank) || 0) + 1);
  for (const [ti, t] of traces.entries()) {
    if (
      t.raw_begin == null ||
      !Number.isInteger(t.global_rank) ||
      unique.get(t.global_rank) !== 1
    )
      continue;
    for (const [ei, e] of t.events.entries()) {
      const op = e.collective,
        ranks = op?.group?.ranks;
      if (
        !op?.comms_id ||
        !op.group.id ||
        !Number.isSafeInteger(op.seq) ||
        !Number.isSafeInteger(op.bytes) ||
        !ranks?.includes(t.global_rank) ||
        ranks.length !== op.group.size ||
        new Set(ranks).size !== ranks.length
      )
        continue;
      const kind = ["send", "recv"].includes(op.op) ? "send_recv" : op.op;
      const key = JSON.stringify([
        op.comms_id,
        op.group.id,
        ranks,
        op.seq,
        kind,
        op.dtype,
        op.bytes,
      ]);
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push({ ti, ei, rank: t.global_rank, op, kind });
    }
  }
  for (const parts of groups.values()) {
    const { kind, op } = parts[0];
    if (
      parts.length < 2 ||
      new Set(parts.map((p) => p.rank)).size !== parts.length
    )
      continue;
    if (kind === "send_recv") {
      parts.sort(
        (a, b) => Number(a.op.op === "recv") - Number(b.op.op === "recv"),
      );
      const [send, recv] = parts;
      if (parts.length !== 2 || send.op.op !== "send" || recv.op.op !== "recv")
        continue;
      function unambiguousPeer(endpoint, actual) {
        const n = endpoint.op.peer_rank,
          ranks = op.group.ranks;
        if (!Number.isSafeInteger(n) || n < 0) return false;
        const candidates = new Set();
        if (ranks.includes(n)) candidates.add(n);
        if (n < ranks.length) candidates.add(ranks[n]);
        return candidates.size === 1 && candidates.has(actual);
      }
      if (
        !unambiguousPeer(send, recv.rank) ||
        !unambiguousPeer(recv, send.rank)
      )
        continue;
    } else if (parts.length !== op.group.ranks.length) continue;
    linked.push({
      kind,
      evidence: "imported_ids",
      endpoints: parts.map((p) => [p.ti, p.ei]),
    });
  }
  return linked;
}
function buildLinks(data) {
  const result = [],
    paired = new Set();
  const endpoint = (t, e) => ({
    trace: t,
    node: t.node,
    rank: t.rank,
    event: e,
    ts: e.ts,
    dur: e.collective?.duration_us ?? e.dur,
  });
  for (const match of data.communication_links ?? importedLinks(data.traces)) {
    const ends = match.endpoints.map(([ti, ei]) => {
      const t = data.traces[ti],
        e = t?.events[ei];
      return e?.collective ? endpoint(t, e) : null;
    });
    if (ends.some((e) => !e)) continue;
    for (const end of ends) paired.add(end.event);
    result.push({
      kind: match.kind,
      evidence: match.evidence,
      ends,
      op: ends[0].event.collective,
    });
  }
  for (const t of data.traces)
    for (const event of t.events) {
      const op = event.collective;
      if (!op || op.part_of_operation || paired.has(event)) continue;
      result.push({
        kind: op.op,
        evidence: "single",
        ends: [endpoint(t, event)],
        op,
      });
    }
  function roleEnd(row, node, role, ts) {
    const candidates =
      node == null
        ? []
        : data.traces.filter((t) => t.node === node && t.role === role);
    const trace = candidates.length === 1 ? candidates[0] : undefined;
    return {
      trace,
      node,
      rank: trace?.rank,
      role,
      ts,
      dur: role === "prefill" ? row.dur : 0,
    };
  }
  for (const row of [
    ...(data.transfers || []),
    ...(data.unplaced_transfers || []),
  ]) {
    const ends = [roleEnd(row, row.source_node, "prefill", row.ts)];
    if (row.destination_node || row.receive_end_ns || row.decode_start_ns)
      ends.push(
        roleEnd(
          row,
          row.destination_node,
          "decode",
          row.receive_us ?? row.decode_us,
        ),
      );
    result.push({
      kind: "kv",
      evidence: ends.length === 2 ? "otel" : "single",
      ends,
      transfer: row,
    });
  }
  return result;
}
const linkTitles = {
  send_recv: "Send → receive",
  all_reduce: "AllReduce",
  all_gather: "AllGather",
  all_to_all: "AllToAll",
  reduce_scatter: "ReduceScatter",
  broadcast: "Broadcast",
  kv: "KV handoff",
};
const evidenceNames = {
  imported_ids: "Matching IDs in imported traces; shared capture unverified",
  comms_id: "Matching communication ID",
  group_sequence: "Inferred from group and sequence",
  single: "One recorded endpoint",
  otel: "Matching request trace and bootstrap room",
};
function routeLabel(end) {
  if (end.role) return (end.node ? end.node + " / " : "") + end.role;
  return end.trace ? rankLabel(end.trace.rank) : end.node || "Unknown node";
}
function byteLabel(n) {
  if (n == null) return "Payload unavailable";
  if (n >= 1048576) return measure(n / 1048576) + " MiB";
  if (n >= 1024) return measure(n / 1024) + " KiB";
  return n + " B";
}
function linkMatches(link) {
  const [from, to] = analysisInterval();
  const node = $("node").value,
    rank = $("rank").value;
  return (
    link.ends.some(
      (e) => (!node || e.node === node) && (!rank || e.rank === rank),
    ) &&
    (link.ends.every((e) => e.ts == null) ||
      link.ends.some(
        (e) =>
          e.ts != null &&
          e.ts <= to &&
          e.ts + (e.dur || 0) >= from,
      ))
  );
}
function inspectLink(link) {
  chosenLink = link;
  const box = $("linkInspector");
  box.replaceChildren();
  const title = document.createElement("strong"),
    context = document.createElement("p");
  title.textContent =
    (linkTitles[link.kind] || link.kind) +
    " · " +
    byteLabel(link.transfer?.logical_bytes ?? link.op?.bytes);
  const receipt = link.transfer;
  context.textContent = [
    evidenceNames[link.evidence],
    receipt
      ? "Trace " +
        (receipt.trace_id || "?") +
        " · room " +
        (receipt.bootstrap_room || "?")
      : "Group " +
        (link.op.group?.id ?? "?") +
        " · sequence " +
        (link.op.seq ?? "?"),
    link.ends.length > 1 && !report.aligned
      ? "Independent rank clocks; cross-rank time order unavailable"
      : null,
  ]
    .filter(Boolean)
    .join(" · ");
  box.append(title, context);
  const path = document.createElement("div");
  path.className = "link-endpoints";
  for (const [index, end] of link.ends.entries()) {
    if (index) {
      const arrow = document.createElement("span");
      arrow.className = "link-connector";
      arrow.textContent = ["send_recv", "kv"].includes(link.kind) ? "→" : "↔";
      path.append(arrow);
    }
    const b = document.createElement("button"),
      node = document.createElement("strong"),
      note = document.createElement("small");
    node.textContent = routeLabel(end);
    const action =
      end.event?.collective?.direction || end.role || "Participant";
    note.textContent =
      action +
      (end.ts != null ? " · " + selectedClock(end.ts) : " · Time unavailable");
    b.append(node, note);
    b.onclick = () => {
      const trace = end.trace;
      if (trace) {
        $("node").value = trace.node || "";
        repopulateRanks();
        $("rank").value = trace.rank;
        updateIntervals();
      }
      details(routeLabel(end), {
        Evidence: evidenceNames[link.evidence],
        Node: end.node,
        "Global rank": trace?.global_rank,
        Role: end.role || trace?.role,
        Operation: link.kind,
        "Original kernel": end.event?.original || end.event?.name,
        "Communication ID": link.op?.comms_id,
        "Group members": link.op?.group?.ranks,
        Sequence: link.op?.seq,
        Bytes: receipt?.logical_bytes ?? end.event?.collective?.bytes,
        "Trace ID": receipt?.trace_id,
        "Bootstrap room": receipt?.bootstrap_room,
        "Endpoint attribution": receipt
          ? "Scheduler span on this serving role"
          : "Device kernel in the rank trace",
        "Clock uncertainty (µs)": report.timing?.[end.node]?.max_error_us,
      });
      if (end.ts != null) {
        const pad = Math.max(40, (end.dur || 0) * 0.8);
        setWindow(end.ts - pad, end.ts + (end.dur || 0) + pad);
      } else refresh();
    };
    path.append(b);
  }
  box.append(path);
  if (
    report.aligned &&
    link.ends.length > 1 &&
    link.ends.every((e) => e.ts != null)
  ) {
    const zoom = document.createElement("button");
    zoom.className = "link-focus";
    zoom.textContent = "Focus operation";
    zoom.onclick = () => {
      const a = Math.min(...link.ends.map((e) => e.ts));
      const b = Math.max(...link.ends.map((e) => e.ts + (e.dur || 0)));
      const pad = Math.max(25, (b - a) * 0.25);
      setWindow(a - pad, b + pad);
    };
    box.append(zoom);
  }
}
function showLinks(mode) {
  const section = $("linksSection"),
    table = $("linkList"),
    inspector = $("linkInspector");
  table.replaceChildren();
  inspector.replaceChildren();
  section.hidden = !["hierarchy","communication"].includes(mode) || !links.length;
  if (section.hidden) return;
  const families = new Map();
  for (const link of links) {
    if (!linkMatches(link)) continue;
    const key = JSON.stringify([
      link.kind,
      link.evidence,
      link.op?.group?.id,
      ...link.ends.map((e) => [e.node, e.rank, e.role]),
    ]);
    if (!families.has(key)) families.set(key, []);
    families.get(key).push(link);
  }
  const n = [...families.values()].reduce(
    (sum, group) => sum + group.length,
    0,
  );
  $("linksCount").textContent = n + " operations in selection";
  if (!n) return;
  const select = document.createElement("select");
  select.setAttribute("aria-label", "Communication path");
  const all = [...families.values()];
  for (const [i, group] of all.entries()) {
    const first = group[0];
    option(
      select,
      String(i),
      (linkTitles[first.kind] || first.kind) +
        " · " +
        first.ends
          .map(routeLabel)
          .join(["send_recv", "kv"].includes(first.kind) ? " → " : " ↔ ") +
        " · " +
        group.length,
    );
  }
  const chooser = document.createElement("input"),
    count = document.createElement("span");
  chooser.type = "number";
  chooser.min = "1";
  chooser.step = "1";
  chooser.setAttribute("aria-label", "Operation number");
  const selectedFamily = all.findIndex((group) => group.includes(chosenLink));
  select.selectedIndex = Math.max(0, selectedFamily);
  chooser.value = String(
    Math.max(0, all[select.selectedIndex].indexOf(chosenLink)) + 1,
  );
  function choose() {
    const group = all[select.selectedIndex];
    chooser.max = String(group.length);
    const index = Math.max(
      0,
      Math.min(group.length - 1, Math.floor(Number(chooser.value) || 1) - 1),
    );
    chooser.value = String(index + 1);
    count.textContent = "of " + group.length;
    inspectLink(group[index]);
  }
  select.onchange = () => {
    chooser.value = "1";
    choose();
  };
  chooser.onchange = choose;
  const lab = document.createElement("label");
  lab.append("Operation ", chooser, " ", count);
  table.append(select, lab);
  choose();
}
function transferInScope(t) {
  return (
    roleInScope(t.source_node, "prefill") ||
    roleInScope(t.destination_node, "decode")
  );
}
function roleInScope(node, role) {
  const selected = report.traces.find((tr) => tr.rank === $("rank").value);
  const selectedNode = selected?.node || $("node").value;
  if (selectedNode && selectedNode !== node) return false;
  return (
    !selected ||
    (selected.role === role &&
      report.traces.filter((t) => t.node === node && t.role === role).length ===
        1)
  );
}
function transferDetails(transfers) {
  const [startTime, endTime] = analysisInterval();
  const section = $("kvSection"),
    table = $("kvTable");
  table.replaceChildren();
  const records = transfers.filter(
    (t) => t.ts < endTime && t.ts + t.dur > startTime,
  );
  for (const row of records.slice(0, 12)) {
    const b = document.createElement("button");
    b.className = "kv-item";
    const bytes =
      row.logical_bytes == null
        ? "Payload unavailable"
        : (row.logical_bytes / 1048576).toFixed(2) + " MiB";
    b.textContent =
      bytes +
      " · Prefill transfer " +
      fmt(row.dur) +
      (row.receiver_to_decode_us >= 0
        ? " · Received → decode " + fmt(row.receiver_to_decode_us)
        : "");
    b.onclick = () => details("KV handoff", row);
    table.append(b);
  }
  for (const m of report.kv_metrics || []) {
    if (m.status !== "ok") continue;
    if (m.node && !roleInScope(m.node, m.role)) continue;
    const role = report.traces.find((t) => t.rank === $("rank").value)?.role;
    if (role && m.role && role !== m.role) continue;
    const b = document.createElement("button");
    b.className = "kv-item";
    b.textContent =
      m.role +
      " · " +
      m.transfers +
      " transfers · " +
      (m.logical_bytes / 1048576).toFixed(2) +
      " MiB in " +
      fmt(m.interval_ns / 1000);
    b.onclick = () => details("NIXL counter interval", m);
    table.append(b);
  }
  section.hidden = !table.childElementCount;
}
function computeResources(rank) {
  const [startTime, endTime] = analysisInterval();
  const root = $("metrics");
  for (const t of report.traces) {
    if (!visibleTrace(t)) continue;
    const stats = new Map();
    for (const e of t.events) {
      if (!e.gemm || e.ts < startTime || e.ts + e.dur > endTime) continue;
      const key = e.device + "/" + e.gemm.dtype;
      let g = stats.get(key);
      if (!g) {
        g = {
          operations: 0,
          unit: e.gemm.rate_unit || "TFLOP/s",
          duration: 0,
          count: 0,
          dtype: e.gemm.dtype,
          device: e.device,
          ref: e.gemm.reference,
        };
        stats.set(key, g);
      }
      g.operations += e.gemm.operations ?? e.gemm.flops;
      g.duration += e.dur;
      g.count++;
    }
    for (const g of stats.values()) {
      const rate = g.operations / g.duration / 1e6,
        b = document.createElement("button"),
        label = document.createElement("small"),
        v = document.createElement("strong"),
        fraction = document.createElement("span");
      b.className = "metric";
      label.textContent = rankLabel(t.rank) + " · " + g.dtype + " GEMM";
      v.textContent = rateLabel(rate, g.unit);
      fraction.textContent = g.ref
        ? measure((100 * rate) / g.ref.value) + "% of GEMM reference"
        : "";
      b.append(label, v, fraction);
      b.onclick = () =>
        details("Shape-derived GEMM throughput", {
          "Matched kernels": g.count,
          [g.unit === "TOP/s"
            ? "Estimated integer operations"
            : "Estimated FLOPs"]: g.operations,
          "Sum of GPU kernel durations": fmt(g.duration),
          "Measured GEMM reference": g.ref,
          Scope:
            "Complete dense GEMM operations with one correlated device kernel inside the selection.",
        });
      root.append(b);
      $("rates").hidden = false;
    }
  }
}
function collectiveResources(rank) {
  const [startTime, endTime] = analysisInterval();
  const root = $("metrics");
  for (const trace of report.traces) {
    if (!visibleTrace(trace)) continue;
    const groups = new Map();
    for (const event of trace.events) {
      const op = event.collective;
      if (
        op?.algorithm_GB_s == null ||
        event.ts < startTime ||
        event.ts + op.duration_us > endTime
      )
        continue;
      const key = JSON.stringify([
        event.device,
        op.group.id,
        op.op,
        op.peer_rank,
      ]);
      const g = groups.get(key) || { op, count: 0, bytes: 0, us: 0 };
      g.count++;
      g.bytes += op.bytes;
      g.us += op.duration_us;
      groups.set(key, g);
    }
    for (const { op, count, bytes, us } of groups.values()) {
      const card = document.createElement("button");
      card.className = "metric";
      const label = document.createElement("small");
      const value = document.createElement("strong");
      const caption = document.createElement("span");
      const direction =
        op.peer_rank == null
          ? ""
          : (op.direction === "recv" ? " ← " : " → ") + "rank " + op.peer_rank;
      label.textContent = rankLabel(trace.rank) + " · " + op.op + direction;
      value.textContent = rateLabel(bytes / (1000 * us), "GB/s");
      caption.textContent = count + " operations · group " + op.group.id;
      card.append(label, value, caption);
      card.onclick = () =>
        details(label.textContent, {
          "Logical bytes": bytes,
          "Complete operations": count,
          "Sum of GPU operation durations": fmt(us),
          "Rank group": op.group.ranks,
          Method:
            "Logical payload divided by GPU operation time. Select an event for its size, peers and reference.",
        });
      root.append(card);
      $("rates").hidden = false;
    }
  }
}
function setWindow(a, b, interval = "custom") {
  const span = Math.min(bounds[1] - bounds[0], Math.max(0.01, b - a));
  windowStart = Math.max(bounds[0], Math.min(a, bounds[1] - span));
  windowEnd = windowStart + span;
  if (!nativePanel.hidden) nativeWindow(windowStart,windowEnd);
  $("interval").value = span === bounds[1] - bounds[0] ? "" : interval;
  refresh();
}
function rowHeight(r) { return r.kind === "counter" ? 57 : 32; }
function draw() {
  if (!report || !nativePanel.hidden) return;
  const w = Math.max(1, Math.floor(canvas.clientWidth)),
    height = 34 + Math.max(32, rows.reduce((n, r) => n + rowHeight(r), 0)),
    ratio = Math.min(window.devicePixelRatio || 1, 2);
  // Limit the backing store on captures containing many streams.
  const scale = Math.min(ratio, 16000 / Math.max(height, 1));
  const backingWidth = Math.round(w * scale), backingHeight = Math.round(height * scale);
  if (canvas.width !== backingWidth) canvas.width = backingWidth;
  if (canvas.height !== backingHeight) canvas.height = backingHeight;
  canvas.style.height = height + "px";
  ctx.setTransform(scale, 0, 0, scale, 0, 0);
  ctx.fillStyle = "white";
  ctx.fillRect(0, 0, w, height);
  titleWidth = Math.min(205, w * 0.34);
  const left = titleWidth,
    width = w - left - 12,
    delta = windowEnd - windowStart;
  const x = (t) => left + ((t - windowStart) / delta) * width;
  ctx.font = "11px system-ui";
  ctx.fillStyle = "#506575";
  ctx.fillText($("clock").selectedOptions[0].text, 10, 19);
  for (let i = 0; i <= 5; i++) {
    const xx = left + (width * i) / 5;
    ctx.fillStyle = "#e2e9ed";
    ctx.fillRect(xx, 25, 1, height);
    ctx.fillStyle = "#506575";
    const tick = selectedClock(windowStart + (delta * i) / 5);
    ctx.fillText(
      tick,
      Math.min(xx + 3, w - ctx.measureText(tick).width - 3),
      19,
    );
  }
  targets = [];
  const linkedPositions = [];
  let nextY = 29;
  if (!rows.length) ctx.fillText(uiText("No tracks match these settings."), 9, 49);
  rows.forEach(r => {
    const y = nextY, h = rowHeight(r);
    nextY += h;
    ctx.fillStyle = "#e1e8eb";
    ctx.fillRect(0, y + h - 1, w, 1);
    ctx.fillStyle = "#304957";
    const label = r.laneGroup ? r.laneGroup : r.label;
    const indent = r.depth ? Math.min(38, (r.depth - 1) * 6) : 0;
    const prefix = r.depth ? "L" + r.depth + "  " : "";
    ctx.fillText(prefix + short(uiText(label), Math.floor((left - indent - 10 - prefix.length * 6) / 6.1)), 9 + indent, y + 19);
    ctx.save();
    ctx.beginPath();
    ctx.rect(left, y, width, h - 2);
    ctx.clip();
    if (r.kind === "counter") {
      const points = r.points.filter((p) =>
        p.length >= 3
          ? p[2] <= windowEnd && p[0] >= windowStart
          : p[0] >= windowStart && p[0] <= windowEnd,
      );
      let max = 0;
      for (const p of points) max = Math.max(max, p[1]);
      ctx.fillStyle = "#268b7333";
      ctx.strokeStyle = color.counter;
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      points.forEach((p, i) => {
        const xx = x(p[0]),
          yy = y + h - 4 - ((h - 12) * p[1]) / (max || 1);
        if (p.length >= 3) {
          if (i && points[i-1][0] === p[2]) ctx.lineTo(x(p[2]), yy);
          else ctx.moveTo(x(p[2]), yy);
          ctx.fillRect(x(p[2]), yy, Math.max(1,xx-x(p[2])), y+h-3-yy);
          ctx.lineTo(xx, yy);
        } else if (i) ctx.lineTo(xx, yy);
        else ctx.moveTo(xx, yy);
        if (points.length < 180) ctx.fillRect(xx - 1, yy - 1, 2, 2);
      });
      ctx.stroke();
      ctx.restore();
      ctx.save();
      if (points.length) {
        const unit = r.unit || "";
        ctx.fillStyle = "#385c55";
        ctx.font = "10px system-ui";
        ctx.fillText("↑ " + rateLabel(max, unit), 9, y + 38);
      }
      targets.push({ y, row: r, points });
    } else {
      const visible = [];
      for (const e of r.events) {
        if (e.ts >= windowEnd || e.ts + e.dur <= windowStart) continue;
        const a = Math.max(left, x(e.ts)),
          b = Math.min(w - 12, x(e.ts + e.dur)),
          sw = Math.max(1, b - a);
        ctx.fillStyle = color[e.kind] || color[r.kind] || color.stage;
        ctx.fillRect(a, y + 5, sw, 21);
        if (sw > 42) {
          ctx.fillStyle = "white";
          ctx.fillText(
            short(displayName(e), Math.floor(sw / 6.8)),
            a + 3,
            y + 20,
          );
        }
        if (selection?.event === e || (selection?.event && selection.event.transfer && selection.event.transfer === e.transfer)) {
          ctx.strokeStyle = "#101828";
          ctx.lineWidth = 2;
          ctx.strokeRect(a, y + 4, Math.max(sw, 2), 23);
        }
        visible.push({ a, b, e });
        if ($("view").value === "communication" && chosenLink) {
          const member = chosenLink.ends.findIndex((end) =>
            end.event
              ? end.event === e
              : chosenLink.transfer &&
                ((end.role === "prefill" && chosenLink.transfer === e) ||
                  (end.role === "decode" &&
                    chosenLink.transfer === e.transfer)),
          );
          if (member >= 0 && e.ts >= windowStart)
            linkedPositions.push({ member, x: x(e.ts), y: y + 15 });
        }
      }
      targets.push({ y, row: r, visible });
    }
    ctx.restore();
  });
  if (linkedPositions.length) {
    linkedPositions.sort((a, b) => a.member - b.member);
    ctx.save();
    ctx.strokeStyle = "#56356f";
    ctx.fillStyle = "white";
    ctx.lineWidth = 2;
    if (report.aligned && linkedPositions.length > 1) {
      ctx.setLineDash([4, 3]);
      ctx.beginPath();
      linkedPositions.forEach((p, i) =>
        i ? ctx.lineTo(p.x, p.y) : ctx.moveTo(p.x, p.y),
      );
      ctx.stroke();
      ctx.setLineDash([]);
    }
    for (const p of linkedPositions) {
      ctx.beginPath();
      ctx.arc(p.x, p.y, 4, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
    }
    ctx.restore();
  }
  paintSelection(x, w, height);
  $("range").textContent =
    selectedClock(windowStart) + " – " + selectedClock(windowEnd);
}
function eventAt(visible, px) {
  let nearest;
  let distance = 3;
  for (let i = visible.length - 1; i >= 0; i--) {
    const item = visible[i];
    const gap = Math.max(item.a - px, px - Math.max(item.a + 1, item.b), 0);
    if (gap === 0) return item;
    if (gap < distance) { nearest = item; distance = gap; }
  }
  return nearest;
}
function selectAt(px, py) {
  const hit = targets.find((t) => py >= t.y && py < t.y + rowHeight(t.row));
  if (!hit) return clearSelection();
  if (px < titleWidth) {
    if (selection?.type === "area") return toggleAreaTrack(hit.row);
    resetSelection();
    details(hit.row.label, {Track: hit.row.label, Type: hit.row.kind, Events: hit.row.events?.length, Samples: hit.row.points?.length});
    refresh();
    return;
  }
  if (hit.points) {
    const ts =
      windowStart +
      ((px - titleWidth) / (canvas.clientWidth - titleWidth - 12)) *
        (windowEnd - windowStart);
    let best = null;
    let distance = Infinity;
    for (const p of hit.points) {
      const start = p.length >= 3 ? p[2] : p[0];
      const gap = Math.max(start - ts, ts - p[0], 0);
      if (gap < distance) { best = p; distance = gap; }
    }
    if (!best || (best.length >= 3 && distance > 0)) return clearSelection();
    {
      const r = hit.row;
      selection = {type: "sample", label: r.label, point: best, start: best[2] ?? best[0], end: best[0]};
      refresh();
      details(r.name, {
        Device: r.device,
        Time: fmt(best[0]),
        Value: rateLabel(best[1], r.unit),
        "Original sample": r.recordedUnit ? best[1] * r.baseline.value / 100 : best[1],
        Unit: r.recordedUnit || r.unit,
        Source: r.source,
        Scope: r.scope,
        "Sample window": best.length > 2 ? fmt(best[0] - best[2]) : undefined,
        Baseline: r.baseline?.value,
        "Baseline utilization": r.baseline?.value
          ? measure(r.recordedUnit ? best[1] : (100 * best[1]) / r.baseline.value) + "%"
          : undefined,
      });
    }
    return;
  }
  const target = eventAt(hit.visible, px);
  if (!target) return clearSelection();
  inspectEvent(target.e, hit.row.label);
}
function inspectEvent(event, label) {
  selection = {type: "event", label, event, start: event.ts, end: event.ts + event.dur};
  const match = eventLinks.get(event.transfer || event);
  if (match && $("view").value === "communication") chosenLink = match;
  refresh();
  if (event.collective) {
    const op = event.collective;
    details(op.op, {
      Track: label,
      Kernel: event.original || event.name,
      Direction: op.direction,
      "Peer rank": op.peer_rank,
      Group: op.group,
      Sequence: op.seq,
      "Data type": op.dtype,
      "Logical bytes": op.bytes,
      "Operation time": op.duration_us == null ? null : fmt(op.duration_us),
      "GPU kernels": op.kernel_count,
      "Algorithm bandwidth (GB/s)": op.algorithm_GB_s,
      "NCCL bus bandwidth (GB/s)": op.bus_GB_s,
      "Relative to nccl-tests":
        op.reference_pct == null ? null : measure(op.reference_pct) + "%",
      "Measured reference": op.reference,
      "Part of a multi-kernel operation": op.part_of_operation,
      Unavailable: op.unavailable,
    });
  } else
    details(displayName(event), {
      Track: label,
      ...event,
      ts: fmt(event.ts),
      dur: fmt(event.dur),
    });
}
function loc(ev) {
  const box = canvas.getBoundingClientRect();
  return [ev.clientX - box.left, ev.clientY - box.top];
}
let currentView = "overview";
for (const id of ["view", "depth", "scale"]) $(id).onchange = () => {
  if ($("view").value === "raw") {
    $("view").value = currentView;
    openNative();
    return;
  }
  currentView = $("view").value;
  clearSelection();
};
$("node").onchange = () => {
  resetSelection();
  repopulateRanks();
  if (!nativePanel.hidden) openNative();
  else if (report) showCaptureIssue(report.traces.filter(visibleTrace));
  if (["rank", "local_utc"].includes($("clock").value))
    $("clock").value = "capture";
  updateIntervals();
  refresh();
};
$("rank").onchange = () => {
  resetSelection();
  if (!nativePanel.hidden) openNative();
  else if (report) showCaptureIssue(report.traces.filter(visibleTrace));
  if (!$("rank").value && ["rank", "local_utc"].includes($("clock").value))
    $("clock").value = "capture";
  if (
    $("clock").value === "local_utc" &&
    !report.traces.find((t) => t.rank === $("rank").value)?.rank_origin_unix_ns
  )
    $("clock").value = "rank";
  updateIntervals();
  refresh();
};
$("clock").onchange = () => {
  if (["rank", "local_utc"].includes($("clock").value) && !$("rank").value) {
    const candidate = report.traces.find(
      (t) =>
        visibleTrace(t) &&
        ($("clock").value !== "local_utc" || t.rank_origin_unix_ns),
    );
    if (candidate) $("rank").value = candidate.rank;
    else $("clock").value = "capture";
    updateIntervals();
  }
  refresh();
};
$("names").onchange = () => {
  updateIntervals();
  refresh();
};
$("interval").onchange = (e) => {
  resetSelection();
  if (!e.target.value) {
    setWindow(...bounds);
    return;
  }
  const s = stages[Number(e.target.value)];
  setWindow(s.e.ts, s.e.ts + s.e.dur, e.target.value);
};
$("fit").onclick = () => {
  $("interval").value = "";
  resetSelection();
  setWindow(...bounds);
};
function zoom(f) {
  const mid = (windowEnd + windowStart) / 2,
    half = ((windowEnd - windowStart) * f) / 2;
  setWindow(mid - half, mid + half);
}
$("plus").onclick = () => zoom(0.5);
$("minus").onclick = () => zoom(2);
$("png").onclick = () => {
  const figure = document.createElement("canvas");
  const w = canvas.clientWidth,
    h = canvas.clientHeight,
    margin = 20;
  const metrics = [...$("metrics").children].map((e) =>
    e.innerText.replaceAll("\n", "   "),
  );
  const notes = items
    .slice(0, 3)
    .map(
      (e) =>
        e.name +
        " · " +
        rankLabel(e.rank) +
        " · " +
        fmt(e.dur) +
        " at " +
        fmt(e.ts),
    );
  const footer = metrics.length + notes.length;
  const scale = Math.min(
    2,
    16000 / (h + 145 + 24 * footer),
    Math.sqrt(25e6 / (w * (h + 145 + 24 * footer))),
  );
  figure.width = Math.floor(w * scale);
  figure.height = Math.floor((h + 145 + 24 * footer) * scale);
  const g = figure.getContext("2d");
  g.scale(scale, scale);
  g.fillStyle = "white";
  g.fillRect(0, 0, w, figure.height / scale);
  g.fillStyle = "#152f3e";
  g.fillRect(0, 0, w, 72);
  g.fillStyle = "white";
  g.font = "bold 20px system-ui";
  g.fillText("ServeUtil  ·  " + $("title").innerText, margin, 29);
  g.fillStyle = "#c7d9df";
  g.font = "13px system-ui";
  g.fillText(
    $("view").selectedOptions[0].text +
      "   |   " +
      ($("rank").selectedOptions[0]?.text || "All ranks") +
      "   |   " +
      fmt(windowStart) +
      " – " +
      fmt(windowEnd),
    margin,
    52,
  );
  g.drawImage(canvas, 0, 76, w, h);
  let y = h + 99;
  for (const [name, lines] of [
    ["Resources in selection", metrics],
    ["Optimization opportunities", notes],
  ]) {
    if (!lines.length) continue;
    g.fillStyle = "#1b4048";
    g.font = "bold 13px system-ui";
    g.fillText(name, margin, y);
    y += 19;
    g.fillStyle = "#41535a";
    g.font = "12px system-ui";
    for (const line of lines) {
      g.fillText(line, margin, y);
      y += 22;
    }
  }
  figure.toBlob((blob) => {
    if (!blob) return;
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = "serveutil-timeline.png";
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  });
};
async function unpack(raw) {
  let data = JSON.parse(raw);
  if (data?.encoding === "gzip+base64") {
    const binary = atob(data.payload);
    const bytes = Uint8Array.from(binary, (ch) => ch.charCodeAt(0));
    const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("gzip"));
    raw = await new Response(stream).text();
    data = JSON.parse(raw);
  }
  if (data?.aligned && data.time_origin_unix_ns == null &&
      data.kv_metrics?.some(row => row?.status === "ok" && Number.isFinite(row.ts))) {
    // Read original integer tokens: JSON.parse rounds Unix nanoseconds.
    const clock = await readInWorker(new File([raw], "report.json"), {recoverReportOrigin: true});
    if (clock.origin != null) data.time_origin_unix_ns = clock.origin;
  }
  return data;
}
async function importFile(file, metadataOnly = false) {
  if (/\.html$/i.test(file.name)) {
    const html = await file.text();
    const content =
      /<script\s+id="capture-data"\s+type="application\/json">([\s\S]*?)<\/script>/i.exec(
        html,
      );
    if (!content)
      throw Error("This HTML file does not contain a ServeUtil capture.");
    return unpack(content[1]);
  }
  return readInWorker(file, {metadataOnly});
}
async function readInWorker(file, options) {
  const url = URL.createObjectURL(
    new Blob([$("import-worker").textContent], { type: "text/javascript" }),
  );
  const worker = new Worker(url);
  try {
    return await new Promise((resolve, reject) => {
      worker.onmessage = ({ data }) =>
        data.error ? reject(Error(data.error)) : resolve(data);
      worker.onerror = (e) => reject(Error(e.message));
      worker.postMessage({ file, ...options });
    });
  } finally {
    worker.terminate();
    URL.revokeObjectURL(url);
  }
}
async function jsonClock(file) {
  try {
    return (await importFile(file, true)).traces[0]?.raw_epoch;
  } catch (_) {
    // Keep the original for native import and its own diagnostics.
    return undefined;
  }
}
// Older observe() manifests registered every native output as a timeline.
// Read only a header, even for a compressed attachment in a portable report.
async function observedSideFile(source) {
  if (!/\.(json|html|txt|stacks|folded)(\.gz)?$/i.test(source.name)) return false;
  let offset = 0;
  const stream = source.file ? source.file.stream() : new ReadableStream({
    pull(controller) {
      if (offset >= source.payload.length) return controller.close();
      const part = atob(source.payload.slice(offset, offset + 65536));
      offset += 65536;
      controller.enqueue(Uint8Array.from(part, ch => ch.charCodeAt(0)));
    },
  });
  const compressed = !source.file || /\.gz$/i.test(source.name);
  const reader = (compressed ? stream.pipeThrough(new DecompressionStream("gzip")) : stream).getReader();
  const prefix = new Uint8Array(4096);
  let size = 0;
  try {
    while (size < prefix.length) {
      const {value, done} = await reader.read();
      if (done) break;
      const bytes = value.subarray(0, prefix.length - size);
      prefix.set(bytes, size);
      size += bytes.length;
    }
  } catch {
    return false;
  } finally {
    reader.cancel().catch(() => {});
  }
  const head = new TextDecoder().decode(prefix.subarray(0, size)).trimStart();
  if (/\.json(\.gz)?$/i.test(source.name))
    return /^\{\s*"schema"\s*:\s*"[\w.\-]*chakra|^\[\s*\[\s*-?\d/.test(head);
  if (/\.html(\.gz)?$/i.test(source.name)) return head.includes("<title>GPU Memory Timeline HTML</title>");
  return /^[^\r\n]*\.py\(\d+\):[^\r\n]* \d+(?:\r?\n|$)/.test(head);
}
function reportMember(data, source) {
  return data?.traces?.find(t => t.rank === source.rank && t.node == source.node &&
    (t.source_path ? t.source_path === source.sourcePath : t.file === source.name));
}
async function loadEmbeddedReport(data, sources) {
  registerCaptureDownload(sources);
  const sideFiles = new Set();
  for (const src of sources) {
    if (src.kind !== "trace" || !src.payload) continue;
    const member = reportMember(data, src);
    if (member?.native_only && await observedSideFile(src)) {
      src.kind = "artifact";
      sideFiles.add(member);
    }
  }
  if (sideFiles.size) data.traces = data.traces.filter(t => !sideFiles.has(t));
  setOriginals(sources);
  load(data);
}
async function portableFile(file) {
  const stream = () =>
    /\.gz$/i.test(file.name)
      ? file.stream().pipeThrough(new DecompressionStream("gzip"))
      : file.stream();
  const reader = stream().getReader();
  let prefix;
  try {
    const chunk = await reader.read();
    prefix = new TextDecoder().decode(chunk.value?.subarray(0, 8192));
  } finally {
    reader.cancel().catch(() => {});
  }
  if (
    !/"schema"\s*:\s*"serveutil\.report\/1"|"encoding"\s*:\s*"gzip\+base64"/.test(
      prefix,
    )
  )
    return null;
  const data = await unpack(await new Response(stream()).text());
  return data?.schema === "serveutil.report/1" ? data : null;
}
async function openEmbeddedSources(sources) {
  registerCaptureDownload(sources);
  const folder = sources.every(item => item.kind === "folder");
  const files = await Promise.all(sources.map(async item => {
    const file = new File([await originalBlob(item)], item.name);
    if (item.chromeJson) preparedDownloads.set(file, item.chromeJson);
    if (captureDownloads.has(item)) captureDownloads.set(file, captureDownloads.get(item));
    if (folder) Object.defineProperty(file, "webkitRelativePath", {value:"capture/"+item.relative_path});
    return file;
  }));
  if (folder) await openCaptureFiles(files);
  else await openFiles(files);
}
async function openOriginalFile() {
  resetSelection();
  report = null;
  document.body.classList.add("empty");
  await openNative();
}
async function openFiles(files) {
  if (!files.length) return;
  const status = document.body.classList.contains("empty")
    ? $("importStatus")
    : $("summary");
  if (nativeFrame || !nativePanel.hidden) closeNative();
  let sources = [],
    traces = [],
    hardware = [],
    findings = [];
  let last, problem;
  for (const file of files) {
    status.textContent = "Reading " + file.name + "…";
    if (
      /\.html$/i.test(file.name) &&
      /id="capture-data"/i.test(await file.text())
    ) {
      if (files.length > 1) {
        status.textContent = "Open standalone reports one at a time.";
        return;
      }
      try {
        const html = await file.text();
        const data = await importFile(file);
        const embedded = rawSourcesIn(html);
        if (data) {
          await loadEmbeddedReport(data, embedded);
        } else if (embedded.length) await openEmbeddedSources(embedded);
        else throw Error("This HTML file has no report or trace attached.");
      } catch (err) {
        status.textContent = err.message;
      }
      return;
    }
    const source = fileOriginal(file);
    sources.push(source);
    if (!/\.(json|gz)$/i.test(file.name)) continue;
    try {
      const portable = await portableFile(file);
      if (portable && files.length === 1) {
        setOriginals([]);
        load(portable);
        return;
      }
      if (portable) {
        status.textContent = "Open portable reports one at a time.";
        return;
      }
      last = await importFile(file);
      if (
        !last.traces?.length ||
        last.traces.every((t) => !t.events.length && !t.counters.length)
      )
        continue;
      for (const t of last.traces) {
        const rank = files.length > 1 ? String(traces.length) : t.rank;
        source.rank = rank;
        traces.push({ ...t, rank });
      }
      hardware.push(...(last.hardware || []));
      findings.push(...(last.findings || []));
    } catch (err) {
      problem = err;
    }
  }
  setOriginals(sources);
  if (traces.length) {
    load({
      ...last,
      traces,
      hardware,
      findings,
      aligned: traces.length === 1,
      alignment_note:
        traces.length > 1
          ? "Each imported worker has its own origin. Open a capture report for clock-aligned global timing."
          : last.alignment_note,
    });
  } else {
    if (problem) status.textContent = problem.message;
    await openOriginalFile();
  }
}
$("choose").onclick = () => $("file").click();
$("file").onchange = async (e) => {
  await openFiles([...e.target.files]);
  e.target.value = "";
};
async function openCaptureFiles(picked) {
  const status = document.body.classList.contains("empty")
    ? $("importStatus")
    : $("summary");
  if (!picked.length) return;
  try {
    const byPath = new Map(
      picked.map((f) => [
        f.webkitRelativePath.split("/").slice(1).join("/"),
        f,
      ]),
    );
    const manifestFile = byPath.get("capture.json");
    if (!manifestFile)
      throw Error("Select the capture folder containing capture.json.");
    const manifest = JSON.parse(await manifestFile.text()),
      traces = [],
      sources = [];
    for (const item of manifest.profiler_artifacts || []) {
      const path = item.file.replaceAll("\\", "/");
      const file = byPath.get(path);
      sources.push({kind: "artifact", file, missing: !file, cycle: item.cycle,
        sourcePath: path, name: path.split("/").pop()});
    }
    let data = null;
    if (byPath.has("report.json")) {
      data = await unpack(await byPath.get("report.json").text());
      if (data?.schema !== "serveutil.report/1") throw Error("Unrecognized ServeUtil report.json");
    } else if (byPath.has("report.html")) {
      data = await importFile(byPath.get("report.html"));
    }
    const clocks = new Map(
      (manifest.nodes || []).map((n) => [n.name, n.clock]),
    );
    const epochs = [];
    const sameHost =
      new Set(manifest.traces.map((entry) => entry.node)).size <= 1;
    for (const [i, entry] of manifest.traces.entries()) {
      const f = byPath.get(entry.file.replaceAll("\\", "/"));
      if (entry.pending || (!f && entry.export_error)) {
        sources.push({kind: "unavailable", sourcePath: entry.file,
          reason: entry.pending ? "Native export is pending" : entry.export_error});
        continue;
      }
      if (!f) throw Error("Missing capture file: " + entry.file);
      const rank = String(entry.rank ?? i);
      const source = {
        ...fileOriginal(f),
        rank,
        node: entry.node,
        sourcePath: entry.file,
        title: rank + " · " + f.name,
        kind: entry.auxiliary ? "auxiliary" : "trace",
      };
      sources.push(source);
      const member = reportMember(data, source);
      if (entry.native_output && !entry.auxiliary && (!data || member?.native_only) &&
          await observedSideFile(source)) {
        source.kind = "artifact";
        if (member) data.traces = data.traces.filter(t => t !== member);
        continue;
      }
      const variants = (entry.native_exports || []).map(path => [path, "export"]);
      if (entry.native_binary) variants.unshift([entry.native_binary, "variant"]);
      for (const [path, kind] of variants) {
        const file = byPath.get(path.replaceAll("\\", "/"));
        if (!file) throw Error("Missing capture file: " + path);
        const variant = {...fileOriginal(file), rank, node:entry.node, kind,
          sourcePath:entry.file, title:rank+" · "+file.name};
        if (kind === "export") variant.rawEpoch = await jsonClock(file);
        sources.push(variant);
      }
      const clock = clocks.get(entry.node);
      const knownClock =
        sameHost ||
        (Number.isSafeInteger(clock?.uncertainty_ns) &&
          Number.isSafeInteger(clock?.offset_ns));
      if (data || entry.auxiliary) {
        const t = !entry.auxiliary && member;
        if (t?.source_epoch_ns && knownClock) source.epoch = t.source_epoch_ns;
        else if (knownClock && /\.json(?:\.gz)?$/i.test(f.name)) {
          const epoch = await jsonClock(f);
          if (epoch != null) source.epoch = String(BigInt(epoch) + BigInt(clock?.offset_ns ?? 0));
        }
      } else {
        let worker;
        if (!entry.native_output || /\.json(?:\.gz)?$/i.test(f.name)) {
          try {
            worker = (await importFile(f)).traces[0];
          } catch (err) {
            worker = { parse_error: err.message, events: [], counters: [] };
          }
        }
        const t = {
          ...(worker || { native_only: true, events: [], counters: [] }),
          source_path: entry.file,
          file: f.name,
          rank,
          node: entry.node,
          role: entry.role,
        };
        traces.push(t);
        if (t.raw_epoch != null && knownClock)
          source.epoch = String(
            BigInt(t.raw_epoch) + BigInt(clock?.offset_ns ?? 0),
          );
        epochs.push(
          source.epoch != null
            ? BigInt(source.epoch) + BigInt(Math.round(t.raw_begin * 1000))
            : null,
        );
      }
    }
    if (!data) {
      if (!traces.length) {
        if (!sources.length) throw Error("No traces found in capture.");
        setOriginals(sources);
        await openOriginalFile();
        return;
      }
      const timed = epochs.filter(
        (_, i) => !traces[i].native_only && !traces[i].parse_error,
      );
      const aligned = timed.length > 0 && timed.every((x) => x != null);
      const zero = aligned ? timed.reduce((a, b) => (a < b ? a : b)) : null;
      if (aligned) {
        traces.forEach((t, i) => {
          if (epochs[i] == null) return;
          const off = Number(epochs[i] - zero) / 1000;
          t.rank_origin_us = off;
          for (const e of t.events) e.ts += off;
          for (const c of t.counters)
            for (const point of c.points) point[0] += off;
        });
      }
      data = {
        schema: "serveutil.report/1",
        engine: manifest.engine,
        traces,
        aligned,
        status: manifest.status,
        error: manifest.error,
        collection_errors: manifest.collection_errors,
        calibration_error: manifest.calibration_error,
        export_warnings: manifest.export_warnings,
        time_origin_unix_ns: zero?.toString(),
        telemetry: {
          analysis:
            "Raw worker traces. Generate report.json with serveutil report to include hardware samples and interval findings.",
        },
        hardware: [],
        findings: [],
        alignment_note: aligned ? undefined : "Independent worker clocks",
      };
    }
    setOriginals(sources);
    closeNative();
    load(data);
  } catch (err) {
    status.textContent = err.message;
  }
};
$("captureFolder").onchange = async (event) => {
  const picked=[...event.target.files];
  event.target.value="";
  await openCaptureFiles(picked);
};
function enableTraceDrop(surface) {
  surface.addEventListener("dragover", (e) => {
    if (!e.dataTransfer.types.includes("Files")) return;
    e.preventDefault();
    document.body.classList.add("dragging");
  });
  surface.addEventListener("dragleave", (e) => {
    if (!e.relatedTarget) document.body.classList.remove("dragging");
  });
  surface.addEventListener("drop", (e) => {
    if (!e.dataTransfer.files.length) return;
    e.preventDefault();
    document.body.classList.remove("dragging");
    // Replacing the timeline destroys its document. Keep dropped Blobs readable
    // in the outer window throughout import, including large streamed traces.
    const files = Array.from(e.dataTransfer.files, file =>
      file instanceof File ? file : new File([file], file.name, {
        type: file.type, lastModified: file.lastModified,
      })
    );
    openFiles(files);
  });
}
enableTraceDrop(window);
new ResizeObserver(draw).observe(canvas.parentElement);
unpack($("capture-data").textContent)
  .then(async (initial) => {
    if (initial) await loadEmbeddedReport(initial, originals);
    else if (originals.length) await openEmbeddedSources(originals);
    else setOriginals([]);
  })
  .catch((err) => {
    $("importStatus").textContent = "Unable to read capture: " + err.message;
  });
