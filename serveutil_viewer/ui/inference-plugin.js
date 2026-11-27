// Serving-specific tracks and filters for the pinned Perfetto UI.
class ServeUtilPlugin {
  static id = "org.serveutil.Inference";
  onTraceLoad(trace) {
    trace.onTraceReady.addListener(() => this.setup(trace));
  }
  constructor() {
    this.groups = [];
    this.hidden = new Set();
    this.depth = "all";
    this.names = "original";
    this.kind = "all";
    this.datasets = [];
    this.curveStyle = "line";
  }
  label(en, zh) {
    return parent.document.documentElement.lang.startsWith("zh") ? zh : en;
  }
  async setup(trace) {
    // Set the initial drawer size only. Perfetto retains its resize and collapse controls.
    const root = document.querySelector(".pf-ui-main");
    if (root) {
      root.style.setProperty("--details-content-height", Math.max(112, Math.min(190, Math.round(innerHeight * .23))) + "px");
      initCssConstants(root);
    }
    const workspace = trace.currentWorkspace;
    this.originalRoots = [...workspace.children];
    this.categoryFor = new Map();
    this.grouped = false;
    this.trace = trace;
    const categories = new Map();
    const group = (key, title) => {
      if (!categories.has(key)) categories.set(key,new TrackNode({name:title,collapsed:false,isSummary:true}));
      return categories.get(key);
    };
    for (const node of this.originalRoots) {
      const children = [node,...node.flatTracks];
      const isGpu = children.some(n => /\b(cuda stream|stream\s*\d+|gpu\s*\d+)\b/i.test(n.name));
      const isCpu = children.some(n => /\b(thread|cpu|python|process|sched)\b|python\d/i.test(n.name));
      const isComm = children.some(n=> /\bnccl\b|collective|kv transfer/i.test(n.name));
      const category = isGpu ? group("gpu","GPU") : isCpu ? group("cpu","CPU") :
        isComm ? group("communication",this.label("Communication","通信")) :
        group("other",this.label("Other recorded tracks","其他原始轨道"));
      this.categoryFor.set(node, category);
      node.expandAll();
    }
    this.categories = [...categories.values()];
    for (const desc of trace.tracks.getAllTracks()) {
      const renderer = desc.renderer;
      if (!(renderer instanceof SliceTrack) || renderer.rootTableName !== "slice") continue;
      const source = renderer.getDataset();
      if (!source.schema.category || !source.schema.id || !source.schema.depth) continue;
      this.datasets.push({renderer,source,original:renderer.attrs.dataset,levels:renderer.rowCount});
    }
    try {
      await this.addMeasurements(trace);
    } catch (error) {
      this.metricError = String(error);
    }
    this.installBridge(trace);
  }
  async addMeasurements(trace) {
    const series=parent.serveutilMeasurements?.() || [];
    if (!series.length) return;
    const q=str=>"'"+String(str??"").replaceAll("'","''")+"'";
    await trace.engine.query(`CREATE TABLE serveutil_series(id INTEGER PRIMARY KEY,name TEXT,unit TEXT,source TEXT,baseline REAL);
      CREATE TABLE serveutil_samples(id INTEGER PRIMARY KEY,series INTEGER,ts INTEGER,dur INTEGER,value REAL,name TEXT,reason TEXT);`);
    const parentGroup=new TrackNode({name:this.label("Resource measurements","资源测量"),isSummary:true,collapsed:false});
    const categories=new Map();
    const section=(key,name,collapsed=false)=>{
      if (!categories.has(key)) categories.set(key,new TrackNode({name,isSummary:true,collapsed}));
      return categories.get(key);
    };
    let id=0;
    for (const [index,s] of series.entries()) {
      const base=Number.isFinite(s.baseline) && s.baseline>0 ? s.baseline : "NULL";
      await trace.engine.query(`INSERT INTO serveutil_series VALUES(${index},${q(s.name)},${q(s.unit)},${q(s.source)},${base});`);
      for (let i=0;i<s.points.length;i+=500) {
        const values=s.points.slice(i,i+500).map(([ts,end,value,name,reason])=>
          `(${++id},${index},${ts},${end-ts},${Number.isFinite(value)?value:"NULL"},${q(name??s.name)},${q(reason)})`);
        await trace.engine.query("INSERT INTO serveutil_samples VALUES "+values.join(","));
      }
      const uri="serveutil/series/"+index;
      function add(group,tag,title,renderer) {
        trace.tracks.registerTrack({uri:uri+tag,title,renderer});
        group.addChildLast(new TrackNode({uri:uri+tag,name:title}));
      }
      if (s.category!=="findings") {
        const group = s.category==="bandwidth" ? section("bandwidth",this.label("Bandwidth","带宽")) :
          section("compute",this.label("Compute","算力"));
        const counter = (tag, expression, unit, multiplier = 1) => new ServingCounterTrack({
          trace, uri:uri+tag, unit,
          sqlSource:`SELECT ts,${expression} AS value FROM serveutil_samples WHERE series=${index}`,
        }, s.points, multiplier, () => this.curveStyle);
        add(group,"",s.name+" ("+s.unit+")",counter("","value",s.unit));
        if (base!=="NULL") add(section("relative",this.label("Calibrated utilization","相对实测利用率"),true),"/relative",
          s.name+" (%)",counter("/relative","100*value/"+base,"%",100/base));
      }
      const table="serveutil_window_"+index;
      await trace.engine.query(`CREATE VIEW ${table} AS SELECT w.id,w.ts,w.dur,w.name,
        w.value AS arg_value,s.unit AS arg_unit,s.source AS arg_source,s.baseline AS arg_reference,
        100.0*w.value/NULLIF(s.baseline,0) AS arg_reference_pct,w.reason AS arg_reason
        FROM serveutil_samples w JOIN serveutil_series s ON s.id=w.series WHERE w.series=${index}`);
      const renderer=SliceTrack.create({trace,uri:uri+"/windows",dataset:new SourceDataset({
        schema:{id:NUM,ts:LONG,dur:LONG,name:STR},src:table}),detailsPanel:row=>new DebugSliceTrackDetailsPanel(trace,table,row.id)});
      add(s.category==="findings" ? section("findings",this.label("Optimization opportunities","优化机会"),true) :
        section("windows",this.label("Measurement windows","采样区间"),true),"/windows",s.name,renderer);
    }
    await trace.engine.query("CREATE INDEX serveutil_sample_time ON serveutil_samples(series,ts)");
    for (const key of ["bandwidth","compute","relative","findings","windows"])
      if (categories.has(key)) parentGroup.addChildLast(categories.get(key));
    trace.currentWorkspace.addChildLast(parentGroup);
    this.groups.push(parentGroup);
    raf.scheduleFullRedraw();
  }
  installBridge(trace) {
    const component = this;
    window.serveutilTimeline = {
      get trackCount() { return trace.tracks.getAllTracks().length; },
      get groups() { return component.groups.map(g => g.name); },
      get filtered() { return [...component.hidden]; },
      query: async sql => {
        const result = await trace.engine.query(sql);
        const cols = result.columns(), values = [];
        const it = result.iter({});
        while (it.valid() && values.length < 500) {
          values.push(cols.map(c => String(it.get(c) ?? "")));
          it.next();
        }
        return {cols, values, total:result.numRows()};
      },
      range: () => {
        const s = trace.selection.selection;
        if (s.kind !== "area") return null;
        return {start:String(s.start), end:String(s.end), tracks:s.trackUris.length};
      },
      fitSelection: () => {
        const page = Router.getCurrentRoute().page;
        const range = trace.selection.getTimeSpanOfSelection();
        if ((page && page !== "/" && page !== "/viewer") || !range) return false;
        trace.commands.runCommand("dev.perfetto.FocusSelection");
        return true;
      },
      viewport: () => [trace.timeline.visibleWindow.start.toTime(),trace.timeline.visibleWindow.end.toTime()].map(String),
      go: (start,end) => trace.timeline.panSpanIntoView(BigInt(start),BigInt(end),{align:"zoom",margin:0,animation:"step"}),
      zoom: factor => trace.timeline.zoom(factor,0.5),
      redraw: () => raf.scheduleFullRedraw(),
    };
    this.toolbar = parent.document.getElementById("servingControls");
    this.renderControls();
    parent.dispatchEvent(new CustomEvent("serveutil-timeline-ready"));
    let last;
    this.timer=setInterval(()=>{
      const selection = trace.selection.selection;
      const route = Router.getCurrentRoute().page;
      if (this.previousSelection !== selection || this.route !== route) {
        this.previousSelection = selection;
        this.route = route;
        this.renderControls();
        parent.dispatchEvent(new CustomEvent("serveutil-area",{detail:window.serveutilTimeline.range()}));
      }
      const view=window.serveutilTimeline.viewport(), key=view.join("/");
      if (key===last) return;
      last=key;
      parent.dispatchEvent(new CustomEvent("serveutil-viewport",{detail:view}));
    },200);
    trace.trash.defer(() => {
      clearInterval(this.timer);
      if (this.toolbar?.isConnected) import_mithril.default.render(this.toolbar, []);
      delete window.serveutilTimeline;
    });
  }
  filterSlices() {
    for (const {renderer,source,original,levels} of this.datasets) {
      if (this.depth==="all" && this.names==="original" && this.kind==="all") {
        renderer.attrs.dataset=original;
        renderer.rowCount=levels;
        continue;
      }
      const fields=Object.keys(source.schema).map(c => {
        if (c === "depth" && !["all","top"].includes(this.depth)) return "0 AS depth";
        if (c === "name" && this.names==="readable") return `CASE
          WHEN category='kernel' AND lower(name) LIKE '%gemm%' THEN 'GEMM'
          WHEN lower(name) LIKE 'step[decode%' THEN 'Decode'
          WHEN lower(name) LIKE 'step[extend%' THEN 'Prefill'
          ELSE name END AS name`;
        return c;
      });
      const filters=[];
      if (this.depth==="leaf") filters.push("id NOT IN (SELECT parent_id FROM slice WHERE parent_id IS NOT NULL)");
      else if (this.depth==="top") filters.push("depth < 2");
      else if (this.depth!=="all") filters.push("depth="+Number(this.depth));
      if (this.kind==="communication") filters.push("(lower(name) LIKE '%nccl%' OR category='communication')");
      if (this.kind==="copy") filters.push("category IN ('gpu_memcpy','gpu_memset','copy')");
      if (this.kind==="kernel") filters.push("category IN ('kernel','compute','communication','copy','gpu_memcpy','gpu_memset')");
      if (this.kind==="operator") filters.push("category IN ('cpu_op','operator')");
      // Sampling coverage and optimization windows describe physical time,
      // independently of slice depth and the operator filter.
      const condition=filters.length ? " WHERE category LIKE 'serveutil.%' OR ("+filters.join(" AND ")+")" : "";
      renderer.attrs.dataset=new SourceDataset({schema:source.schema,
        src:"SELECT "+fields.join(",")+" FROM ("+source.query()+")"+condition});
      renderer.rowCount=this.depth==="all" ? levels : this.depth==="top" ? Math.min(2,levels) : 1;
    }
    raf.scheduleFullRedraw();
  }
  select(m, title, key, options) {
    return m("label",[title+" ",m("select",{"aria-label":title,value:this[key], onchange:e=>{
      this[key]=e.target.value; this.filterSlices();
    }},options.map(([value,name])=>m("option",{value},name)))]);
  }
  groupByActivity(enabled) {
    const workspace = this.trace.currentWorkspace;
    this.grouped = enabled;
    const resources = this.groups.filter(node => !this.categories.includes(node));
    for (const category of this.categories) {
      category.remove();
      this.hidden.delete(category.name);
    }
    for (const node of this.originalRoots) {
      if (enabled) this.categoryFor.get(node).addChildLast(node);
      else workspace.addChildLast(node);
    }
    if (enabled) for (const category of this.categories) workspace.addChildLast(category);
    for (const node of resources) if (!this.hidden.has(node.name)) workspace.addChildLast(node);
    this.groups = enabled ? [...this.categories, ...resources] : resources;
    this.renderControls();
    raf.scheduleFullRedraw();
  }
  toggle(node) {
    if (this.hidden.delete(node.name)) {
      // Restore the original category order without recreating any tracks.
      const next = this.groups.slice(this.groups.indexOf(node)+1).find(g=>g.parent);
      if (next) this.trace.currentWorkspace.addChildBefore(node,next);
      else this.trace.currentWorkspace.addChildLast(node);
    } else { node.remove(); this.hidden.add(node.name); }
    raf.scheduleFullRedraw();
  }
  renderControls() {
    if (!this.toolbar) return;
    const m = import_mithril.default, trace = this.trace;
    const route = Router.getCurrentRoute().page;
    const timeline = !route || route === "/" || route === "/viewer";
    m.render(this.toolbar, [
        this.metricError && m("span",{role:"alert"},this.metricError),
        m("details.su-display", [
          m("summary",this.label("Display","显示设置")),
          m("div.su-filter-list", [
        m("label",[m("input",{type:"checkbox",checked:this.grouped,
          onchange:e=>this.groupByActivity(e.target.checked)})," "+this.label("Group tracks by activity","按活动分组")]),
        ...this.groups.map(node => m("label",[
          m("input",{type:"checkbox",checked:!this.hidden.has(node.name),onchange:()=>this.toggle(node)})," "+node.name])),
        this.select(m,this.label("Depth","层级"),"depth",[
          ["all",this.label("All levels","全部层级")],["top",this.label("Levels 1–2","一至二层")],
          ...Array.from({length:Math.max(1,...this.datasets.map(d=>d.levels||1))},(_,i)=>[String(i),String(i+1)]),
          ["leaf",this.label("Leaf only","仅叶子")]]),
        this.select(m,this.label("Activity","活动"),"kind",[
          ["all",this.label("All events","全部事件")],["operator","CPU operators"],["kernel","GPU work"],
          ["communication",this.label("Communication","通信")],["copy",this.label("Copies","拷贝")]]),
        this.select(m,this.label("Names","名称"),"names",[
          ["original",this.label("Original","原始")],["readable",this.label("Readable","简洁")]]),
        m("label",[this.label("Resource curves","资源曲线")+" ",m("select",{
          value:this.curveStyle, onchange:e=>{this.curveStyle=e.target.value;raf.scheduleFullRedraw();},
        },[m("option",{value:"line"},this.label("Measured intervals","采样区间折线")),
           m("option",{value:"area"},this.label("Perfetto counter area","Perfetto 填充图"))])]),
          ]),
        ]),
        window.serveutilTimeline && timeline && m("button", {
          disabled:!trace.selection.getTimeSpanOfSelection(),
          onclick:()=>window.serveutilTimeline.fitSelection(),
        },this.label("Fit selection (F)","放大选区（F）")),
        !timeline && m("button",{onclick:()=>Router.navigate("#!/viewer")},this.label("Timeline","时间线")),
        m("button",{onclick:()=>Router.navigate("#!/query")},"SQL"),
        m("button",{onclick:()=>Router.navigate("#!/explore")},this.label("Data explorer","数据浏览")),
    ]);
  }
}


// Use the native counter's axes, resampling settings and tooltips. For a measured
// interval, the value only describes [start,end]. A missing interval stays blank.
class ServingCounterTrack extends CounterTrack {
  constructor(attrs, points, multiplier, style) {
    super(attrs);
    this.windows = points.slice().sort((a,b)=>a[0]<b[0] ? -1 : a[0]>b[0] ? 1 : 0);
    this.maxEnd = [];
    let end;
    for (const point of this.windows) {
      if (end == null || end < point[1]) end = point[1];
      this.maxEnd.push(end);
    }
    this.multiplier = multiplier;
    this.style = style;
  }
  measuredMode() {
    return this.style() === "line" && this.yMode === "value" && this.yDisplay !== "log";
  }
  firstWindow(ts) {
    let low=0, high=this.maxEnd.length;
    while (low<high) {
      const mid=low+Math.floor((high-low)/2);
      if (this.maxEnd[mid]<ts) low=mid+1;
      else high=mid;
    }
    return low;
  }
  findSampleAtPos(pos,timescale) {
    if (!this.measuredMode()) return super.findSampleAtPos(pos,timescale);
    if (!this.dataframe) return;
    const ts=timescale.pxToHpTime(pos.x).toTime();
    for (let i=this.firstWindow(ts);i<this.windows.length;i++) {
      const [start,end,value]=this.windows[i];
      if (start>ts) break;
      if (end>ts || (start===end && ts===start)) return {
        tsRel:Number(BigInt(start)-this.dataframe.start),
        tsEndRel:Number(BigInt(end)-this.dataframe.start),
        lastDisplayValue:value*this.multiplier,
      };
    }
  }
  render(view) {
    if (!this.measuredMode()) return super.render(view);
    const {ctx,timescale,size}=view;
    const drawStepArea = (buffers,transform,color) => {
      const first=timescale.pxToHpTime(0).toTime();
      const last=timescale.pxToHpTime(size.width).toTime();
      let previousEnd;
      ctx.save();
      ctx.strokeStyle=color.setAlpha(1).cssString;
      ctx.lineWidth=1.5;
      ctx.beginPath();
      for (let i=this.firstWindow(first);i<this.windows.length;i++) {
        const [start,end,value]=this.windows[i];
        if (start>last) break;
        if (end<first) continue;
        const x=timescale.timeToPx(start>first ? start : first);
        const right=timescale.timeToPx(end<last ? end : last);
        const scaled=transform.offsetY+transform.scaleY*value*this.multiplier;
        const y=Number.isFinite(scaled) ? Math.max(1,Math.min(this.getHeight()-1,scaled)) : this.getHeight()-1;
        if (start===previousEnd) ctx.lineTo(x,y);
        else ctx.moveTo(x,y);
        ctx.lineTo(Math.max(x+1,right),y);
        previousEnd=end;
      }
      ctx.stroke();
      ctx.restore();
    };
    super.render({...view,renderer:{drawStepArea}});
  }
}
