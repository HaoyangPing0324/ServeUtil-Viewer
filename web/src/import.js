import { Tokenizer, TokenParser } from "@streamparser/json";

// Kineto writes its epoch and some communicator IDs as 64-bit integers.
class TraceTokenizer extends Tokenizer {
  parseNumber(token) {
    const value = super.parseNumber(token);
    return Number.isInteger(value) &&
      !Number.isSafeInteger(value) &&
      /^-?\d+$/.test(token)
      ? token
      : value;
  }
}

function communicator(args) {
  const name = String(args["Collective name"] || "")
    .replaceAll("_", "")
    .toLowerCase();
  const op = {
    send: "send",
    recv: "recv",
    allreduce: "all_reduce",
    broadcast: "broadcast",
    allgather: "all_gather",
    allgatherbase: "all_gather",
    reducescatter: "reduce_scatter",
    reducescatterbase: "reduce_scatter",
    reduce: "reduce",
  }[name];
  if (!op) return;
  let members = args["Process Group Ranks"];
  if (typeof members === "string") {
    try {
      members = JSON.parse(members);
    } catch {
      members = null;
    }
  }
  const group = {
    id:
      args["Process Group Name"] == null
        ? null
        : String(args["Process Group Name"]),
    size: args["Group size"],
  };
  if (Array.isArray(members) && members.every(Number.isSafeInteger))
    group.ranks = members;
  const result = { op, group, seq: args.Seq, dtype: args.dtype };
  const comms = args["Comms Id"];
  if (/^[1-9]\d*$/.test(String(comms))) result.comms_id = String(comms);
  if (op === "send" || op === "recv") {
    result.direction = op;
    result.peer_rank = args[op === "send" ? "Dst Rank" : "Src Rank"];
  }
  const dtype = String(args.dtype || "")
    .replace(/^torch\./, "")
    .toLowerCase();
  const width = {
    bool: 1,
    byte: 1,
    uint8: 1,
    char: 1,
    int8: 1,
    short: 2,
    int16: 2,
    uint16: 2,
    half: 2,
    float16: 2,
    bfloat16: 2,
    bf16: 2,
    float: 4,
    float32: 4,
    int: 4,
    int32: 4,
    uint32: 4,
    long: 8,
    int64: 8,
    uint64: 8,
    double: 8,
    float64: 8,
    complex64: 8,
    complex128: 16,
  }[dtype];
  const incoming = args["In msg nelems"],
    outgoing = args["Out msg nelems"];
  let elements;
  if (
    op === "send" &&
    (outgoing == null || outgoing === 0 || incoming === outgoing)
  )
    elements = incoming;
  else if (
    op === "recv" &&
    (incoming == null || incoming === 0 || incoming === outgoing)
  )
    elements = outgoing;
  else if (op === "all_gather" && incoming * group.size === outgoing)
    elements = outgoing;
  else if (op === "reduce_scatter" && outgoing * group.size === incoming)
    elements = incoming;
  else if (
    ["all_reduce", "reduce", "broadcast"].includes(op) &&
    incoming === outgoing
  )
    elements = incoming;
  if (
    Number.isSafeInteger(elements) &&
    elements >= 0 &&
    Number.isSafeInteger(elements * width)
  )
    result.bytes = elements * width;
  return result;
}

// Match the dense-GEMM shape convention used by serveutil.analysis.matmul_work.
function linkWork(events) {
  const shapes = new Map(), launches = new Map(), kernels = new Map();
  for (const e of events) {
    const a = e.args || {}, id = a["External id"];
    if (id == null) continue;
    if (e.kind === "runtime" && a.correlation != null) launches.set(a.correlation,id);
    if (e.kind !== "operator" || !["aten::mm","aten::bmm","aten::addmm","aten::_int_mm","aten::_scaled_mm"].includes(e.name)) continue;
    const i = e.name === "aten::addmm" ? 1 : 0;
    const left = a["Input Dims"]?.[i], right = a["Input Dims"]?.[i+1];
    if (!Array.isArray(left) || !Array.isArray(right) || ![2,3].includes(left.length) ||
        left.length !== right.length || left.at(-1) !== right.at(-2) ||
        (left.length === 3 && left[0] !== right[0]) ||
        ![...left,...right].every(x => Number.isSafeInteger(x) && x>0)) continue;
    const types = (a["Input type"] || []).map(v => String(v).split("::").at(-1).toLowerCase());
    if (!types[i] || types[i] !== types[i+1]) continue;
    const dtype = ({"signed char":"int8","unsigned char":"uint8",char:"int8"})[types[i]] || types[i];
    const integer = /^(byte|short|int|long|int8|int16|int32|int64|uint8)$/.test(dtype);
    if (!integer && !/^(half|float|double|float16|float32|float64|bfloat16|float8_.+)$/.test(dtype)) continue;
    const ops = 2*(left.length===3 ? left[0] : 1)*left.at(-2)*left.at(-1)*right.at(-1);
    shapes.set(id,{[integer ? "operations" : "flops"]:ops,rate_unit:integer ? "TOP/s" : "TFLOP/s",dtype,shape:[left,right]});
  }
  for (const e of events) {
    if (e.kind !== "compute") continue;
    const a = e.args || {}, id = shapes.has(a["External id"]) ? a["External id"] : launches.get(a.correlation);
    if (!shapes.has(id)) continue;
    if (!kernels.has(id)) kernels.set(id,[]);
    kernels.get(id).push(e);
  }
  for (const [id,matches] of kernels) {
    if (matches.length !== 1) continue;
    const e = matches[0], g = shapes.get(id);
    e.gemm = {...g, [g.rate_unit]:(g.operations ?? g.flops)/(e.dur*1e6)};
  }
}

// Parse in a worker so a long Kineto capture does not block pan and zoom.
function reportOrigin(metrics) {
  // The collector stores ts = (start_ns - capture_origin_ns) / 1000.
  const origins = new Set();
  for (const row of metrics) {
    if (row?.status !== "ok" || row.interval_ns == null || !Number.isFinite(row.ts)) continue;
    const relative = Math.round(row.ts * 1000);
    if (!/^-?\d+$/.test(String(row.start_ns)) || !Number.isSafeInteger(relative)) return;
    origins.add(String(BigInt(row.start_ns) - BigInt(relative)));
  }
  if (origins.size === 1) return origins.values().next().value;
}

self.onmessage = async ({ data: { file, metadataOnly, recoverReportOrigin } }) => {
  try {
    let stream = file.stream();
    if (/\.gz$/i.test(file.name)) {
      stream = stream.pipeThrough(new DecompressionStream("gzip"));
    }
    const reader = stream.getReader();
    const events = [],
      counters = new Map(),
      stack = new Map();
    let origin = Infinity,
      count = 0,
      epoch,
      globalRank;
    const tokenizer = new TraceTokenizer();
    let clockRead = false, recoveredOrigin;
    const parser = new TokenParser({
      paths: recoverReportOrigin ? ["$.kv_metrics"] : metadataOnly
        ? ["$.baseTimeNanoseconds"]
        : [
            "$.traceEvents.*",
            "$.baseTimeNanoseconds",
            "$.distributedInfo.rank",
          ],
      keepStack: false,
    });
    tokenizer.onToken = (token) => parser.write(token);
    tokenizer.onEnd = () => {
      if (!parser.isEnded) parser.end();
    };
    parser.onValue = ({ value: e, key: property }) => {
      if (recoverReportOrigin) {
        if (property === "kv_metrics" && Array.isArray(e)) {
          clockRead = true;
          recoveredOrigin = reportOrigin(e);
        }
        return;
      }
      if (property === "baseTimeNanoseconds") {
        if ((typeof e === "number" || typeof e === "string") && /^-?\d+$/.test(String(e)))
          epoch = String(e);
        return;
      }
      if (property === "rank") {
        if (Number.isSafeInteger(e)) globalRank = e;
        return;
      }
      count++;
      if (!e || !Number.isFinite(e.ts)) return;
      const lane = String(e.tid ?? ""),
        track = String(e.pid ?? "");
      const key = track + "/" + lane;
      if (e.ph === "C") {
        for (const [field, val] of Object.entries(e.args || {})) {
          if (!Number.isFinite(val)) continue;
          const name = !field || field === "value" ? e.name : e.name + " · " + field;
          const id = key + "/" + name;
          if (!counters.has(id))
            counters.set(id, {
              name,
              device: track,
              lane,
              source: "Trace counter",
              points: [],
            });
          counters.get(id).points.push([e.ts, val]);
          origin = Math.min(origin, e.ts);
        }
        return;
      }
      if (e.ph === "B") {
        if (!stack.has(key)) stack.set(key, []);
        stack.get(key).push(e);
        return;
      }
      if (e.ph === "E") {
        const begin = stack.get(key)?.pop();
        if (!begin) return;
        e = { ...begin, ph: "X", dur: e.ts - begin.ts };
      }
      if (e.ph !== "X" || !(e.dur > 0)) return;
      const cat = (e.cat || "").split(","),
        name = e.name || "",
        args = e.args || {};
      let kind,
        label = name;
      if (cat.includes("kernel")) {
        kind =
          args["Collective name"] ||
          /nccl|all.?reduce|all.?gather|reduce.?scatter|all.?to.?all/i.test(
            name,
          )
            ? "communication"
            : "compute";
        if (kind === "compute" && /gemm/i.test(name.split("<")[0]))
          label = "GEMM";
      } else if (cat.includes("gpu_memcpy") || cat.includes("gpu_memset"))
        kind = "copy";
      else if (
        cat.includes("user_annotation") ||
        cat.includes("gpu_user_annotation")
      )
        kind = "stage";
      else if (cat.includes("cpu_op")) kind = "operator";
      else if (cat.includes("cuda_runtime") || cat.includes("cuda_driver")) kind = "runtime";
      else if (cat.includes("python_function")) kind = "python";
      else return;
      const event = {
        kind,
        name: label,
        ts: e.ts,
        dur: e.dur,
        device: ["compute", "copy", "communication"].includes(kind) || cat.includes("gpu_user_annotation") ? String(args.device ?? track) : track,
        lane,
      };
      if (kind === "stage") {
        event.domain = cat.includes("gpu_user_annotation") ? "GPU" : "CPU";
        const sg = /^step\[(EXTEND|DECODE|PREFILL|MIXED)\b/i.exec(name);
        const vl = /^execute_context_(\d+)\(\d+\)_generation_(\d+)\(\d+\)/.exec(
          name,
        );
        if (sg)
          event.name = {
            EXTEND: "Prefill",
            PREFILL: "Prefill",
            DECODE: "Decode",
            MIXED: "Mixed batch",
          }[sg[1].toUpperCase()];
        if (vl)
          event.name = Number(vl[1])
            ? Number(vl[2])
              ? "Mixed batch"
              : "Prefill"
            : Number(vl[2])
              ? "Decode"
              : "Idle";
      }
      if (name !== event.name) event.original = name;
      if (cat.includes("gpu_memcpy") && Number.isSafeInteger(args.bytes) && args.bytes >= 0) {
        const token = /htod|dtoh|dtod|ptop/i.exec(name)?.[0].toLowerCase();
        const direction = {htod:"h2d",dtoh:"d2h",dtod:"device",ptop:"peer"}[token];
        if (direction) event.copy = {direction,bytes:args.bytes,GB_s:args.bytes/(e.dur*1000)};
      }
      if (kind === "communication") event.collective = communicator(args);
      for (const key of [
        "stream",
        "correlation",
        "External id",
        "bytes",
        "Input Dims",
        "Input type",
      ]) {
        if (args[key] !== undefined) (event.args ||= {})[key] = args[key];
      }
      origin = Math.min(origin, e.ts);
      events.push(event);
    };
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      tokenizer.write(value);
      if (clockRead) {
        reader.cancel().catch(() => {});
        self.postMessage({ origin: recoveredOrigin });
        return;
      }
      if (metadataOnly && epoch !== undefined) {
        reader.cancel().catch(() => {});
        self.postMessage({ traces: [{ raw_epoch: epoch }] });
        return;
      }
    }
    if (!tokenizer.isEnded) tokenizer.end();
    if (recoverReportOrigin) {
      self.postMessage({ origin: recoveredOrigin });
      return;
    }
    if (!count && !metadataOnly)
      throw Error("No trace events found in this file.");
    linkWork(events);
    for (const e of events) e.ts -= origin;
    events.sort((a, b) => a.ts - b.ts || b.dur - a.dur);
    const series = [...counters.values()];
    for (const c of series) {
      for (const p of c.points) p[0] -= origin;
      c.points.sort((a, b) => a[0] - b[0]);
    }
    self.postMessage({
      schema: "serveutil.report/1",
      engine: "Imported trace",
      aligned: true,
      hardware: [],
      telemetry: {
        analysis:
          "Raw browser import. Device and network telemetry require a ServeUtil capture.",
      },
      findings: [],
      traces: [
        {
          rank: "0",
          global_rank: globalRank,
          file: file.name,
          events,
          counters: series,
          raw_epoch: epoch,
          raw_begin: Number.isFinite(origin) ? origin : 0,
        },
      ],
    });
  } catch (e) {
    self.postMessage({ error: e.message });
  }
};
