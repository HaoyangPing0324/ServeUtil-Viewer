# 查看推理时间线

运行 `serveutil view CAPTURE`，或在网页版、桌面客户端打开采集目录。**ServeUtil Viewer** 的一张总图包含原始进程、CPU 线程、GPU 流、通信和资源测量。默认保留原始进程和线程树，显示全部事件层级和原始名称。勾选「按活动分组」后可以分别隐藏或显示各类轨道。查看器直接运行项目随附的 Perfetto UI。时间线、快捷键、关联箭头和选区统计由 Perfetto 提供，ServeUtil 插件在同一张图上增加推理筛选和硬件指标。

打开 **显示设置** 可以调整活动分组、层级、名称和资源曲线样式。默认折线覆盖实际采样区间，未测时段留白；选择 **Perfetto 填充图** 可切换到原生计数器显示。

在「所有节点」下选择 rank，可同时查看各节点的同编号 worker。再选择节点，可缩小到该节点。来源列表还可单独打开某次采集的其他 PyTorch 导出文件，查看附加标注或下载原件。

## 定位工作负载

在时间线上方勾选类别，或展开和收起轨道组。可以选择节点、rank 或采集周期。**层级** 可选一至二层、指定层或叶子。**活动** 可筛选 CPU 算子、GPU 工作、通信或拷贝。选回 **全部事件** 即可恢复。**保存原件** 提供原始 trace。**SQL** 和 **数据浏览** 可直接查询同一份已载入的记录。

打开时间线侧栏的 **Overview** 可检查原始元数据和导入错误，**Metrics** 可对当前来源运行 Perfetto 指标。采集出错时，时间线标题旁会出现提示，点击可查看受影响的 worker 或导出文件。

## 选择区间

跨时间和轨道拖动建立选区。手柄自动吸附附近时间片的边界，按住 **Alt** 可自由拖动。点击事件可检查参数并沿关联箭头跳转。下方面板按选中的轨道显示相应的区间统计，拖动上边界即可调节高度。**W/S** 缩放，**A/D** 平移，**F** 放大到当前选区。**区间** 可以直接定位到记录的推理 step。

## 读取资源曲线

展开 **资源测量**，可以查看采集到的 HBM、NVLink、PCIe、网络带宽、计算管线活跃度及基于输入形状的 GEMM 有效算力。GEMM 数值适用于所关联的 GPU kernel 执行区间，硬件计数器值适用于相应采样窗口。**采样区间** 包含覆盖范围、来源、单位及可用的校准值。**相对实测利用率** 等于观测速率除以实测基线。单独导入 PyTorch trace 时，额外指标取决于文件中已有的计数器和输入形状。

多 rank 采集可在 **通信路径** 中跟踪配对的端点，定位集合通信和 PD 传输。跨机时差取决于时钟校准，独立时钟保留各 worker 内部的时序。

没有原始附件的报告仅能展示报告中已有的轨道。完整时间线在 HTTP(S) 下运行，`serveutil view` 和桌面端均使用本机回环服务。双击单个 HTML 文件可打开离线摘要。

## 导出

```bash
serveutil export capture-directory -o overview.json
serveutil export --full capture-directory -o full.json
serveutil export --full rank0.json rank1.json.gz --clocks clocks.json -o full.json
```

默认导出生成推理概要轨道。`--full` 导出原始 Chrome 事件，包括辅助 trace、flow、counter、metadata、stackFrames、samples 和事件参数。多文件 JSON 使用独立的进程、线程和标识符映射，保留各文件原始 header；单一共享 JSON 没有 Perfetto 的原生多机身份表，需要上游原生机器和线程语义时使用完整工作区或其 TAR。裸文件校时表按文件名提供 `origin_ns` 和 `offset_ns`。已有 capture 可直接使用采集记录的时间基准。

## 原始轨道与事件核对

同一份 Qwen3-0.6B 的 H20 采集包含 190,250 条原始记录。分别用项目锁定版本的 Perfetto 和 ServeUtil Viewer 打开后，在两个浏览器中查询并核对哈希。135,972 个时间片（包括时间戳、原始 ID、父项和层级）、2,279,945 条参数记录和 26,609 条关联线完全一致。默认布局保留上游的 12 个轨道条目及其名称、标识和层级路径，另有 74 个资源与分析轨道条目。公开样例对元数据及事件参数做了脱敏。

如需自行核对，在 Viewer 仓库执行 `python packaging/site.py` 构建网页，安装 Playwright 和 Chromium，再运行 `python packaging/verify_parity.py TRACE_OR_CAPTURE`。参数可以是 trace 文件或包含 `capture.json` 的采集目录。对于目录，该命令打开全部 rank 的总图，导出原始数据，将每份文件与采集原件逐字节核对，再用原版 Perfetto 打开相同数据。比对范围包括原始 SQL 表和视图、轨道路径、命令、默认快捷键和当前 trace 的菜单项。两个计数器记录浏览器本次导入耗时，比较时仅归一化它们的耗时值。
