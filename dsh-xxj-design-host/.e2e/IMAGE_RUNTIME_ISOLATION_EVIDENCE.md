# 图像子进程隔离实施证据

日期：2026-12-07

## 目标

消除 xxj-design 与 DSH Desktop 在同一 Windows 宿主进程加载不同 Sharp/libvips 的冲突。长期方案要求 **DSH Host 父进程不加载 Sharp/libvips**，所有图像原生操作在独立子进程中执行；版本对齐仅作为临时止损，不再作为兼容性保障。

## 实现

- 新增 `src/image-runtime/`：JSON 协议、懒启动客户端、子进程入口、私有 runtime 安装器。
- 子进程通过 `fork` 语义启动 `process.execPath`，并设置 `ELECTRON_RUN_AS_NODE=1`；未使用共享 DLL 加载表的 `worker_threads`。
- 私有 Sharp runtime 安装到 `~/.dsh/data/dsh-xxj-design-host/image-runtime`，使用随包锁文件固定 `sharp@0.35.5` 与平台二进制。
- runtime 安装包含 stale lock 恢复、孤儿 staging 清理、损坏安装修复、native load 验证和 Windows 安全的条目级原子切换。
- 图像操作全部移到 `src/image-runtime/operations/`；核心公开 API 保持异步门面，状态机、签名、WeakSet 品牌与同步包验证留在父进程。
- Host 的 `host.js`、`native-attachment-intake.js`、`gui-task-upload.js` 已移除全部 Sharp 加载。
- Host 通过引用计数 lease 管理共享 runtime，关闭时释放；CLI 在 `finally` 中释放。
- 客户端包含序列化队列、请求 ID、启动握手、覆盖排队/安装/启动的总超时、超时强杀、取消、有限重启、空闲回收和幂等释放。写入型操作在不确定失败后禁止自动重放。
- `get_agent_source_images` 的模型可见文本返回真实 `sourceImageIds`，输出 Schema 明确图片 ID 与附件结构；preset skill 要求候选必须使用这些 ID，避免模型虚构证据引用。

## 已验证

1. **父进程零 Sharp**：独立进程导入核心根入口并执行图像检查，操作前后 `process.moduleLoadList` 均无 Sharp/libvips；图像结果来自不同 PID。
2. **独立 PID**：运行时诊断报告图像子进程 PID，与调用进程不同。
3. **Electron 运行时**：使用 DSH 自带 Electron/Node 启动编译后的 `dist/image-runtime/child.js`，ready 与 JPEG 检查结果均成功，stderr 为空。另一 Electron 探针先导入 Host 三个生产模块，再调用 DSH 官方附件保存/读取：父进程原生模块列表为空，附件保存与读取均通过（`native-regression/electron-attachment-coexistence.json`）。
4. **私有 runtime**：精确版本安装、锁文件保留、stale lock 恢复、损坏安装修复通过。
5. **生命周期**：lease 引用计数、重复释放、abort 后强杀与后续重建通过。
6. **核心全量**：562/562，0 fail，0 skip（`native-regression/core-isolated-full.log`）。
7. **Host 全量**：188/188，0 fail，0 skip（`native-regression/host-isolated-full.log`）。
8. **preset**：3/3，0 fail，0 skip。
9. **打包**：`npm pack --dry-run` 确认 child/client/index/installer 与 runtime fixture 的 manifest/lock 均包含在包内。
10. **协议上限**：超过 64 MiB 的 IPC 请求在启动子进程前被拒绝。
11. **独立复审**：GO；无剩余 P0/P1。复审覆盖并验证了总超时、排队上限、普通操作错误不触发重启、写操作不重放、锁文件与 native load 暖启动校验、父进程零 Sharp 和 Host 路径约束。
12. **基线**：`D:/xxj-design/.handoff-stage2-native-baseline-20261208.txt`，784 文件，测后零漂移；旧 `isolated-runtime` 基线早于 `get_agent_source_images` Schema 修复，已被取代。

## 安全边界

- 父进程继续执行路径白名单、canonical path、普通文件/硬链接检查、SHA-256、尺寸复验、状态签名、CAS 与发布门禁。
- 子进程返回普通 JSON 数据，不返回可信品牌对象。
- 大字节结果使用有界 base64 或子进程写文件；原始像素不跨 IPC。
- 未修改 DSH 安装、Sharp 二进制或活动 profile。

## 桌面主链复验（2026-12-08）

- 真实 Session `session-f695ba0b-eecf-4776-9bce-8cbc17236506` 中，任务 `agent_task_90c7b8993ff7fcce35e854ee` 已通过原生附件上传、intake、分组、需求记录与候选理解，到达 `sku-confirmation`（revision 4）。
- 候选正确使用真实 sourceImageId `native-upload-1` 与源图 SHA-256，低置信度材质、尺寸和价格未进入确定事实。
- 验收发现 `get_agent_source_images` 被通用 wrapper 覆盖了自定义输出 Schema，导致缺少 `value.phase` / `value.nextAction`；已修复并补回归。原生流程 5/5，最终 Host 全量 188/188。
- 当时 skill 在 `standard` 模式下不可用；现已改为 Host 全局技能 provider，并新增 `load_product_page_designer` 覆盖没有原生 `skill` 的模式。全模式桌面复验尚未执行。
- 详见 `STAGE2_DESKTOP_NATIVE_ACCEPTANCE_20261208.md`。

## 未覆盖

- 本次候选 `blockingQuestions=[]`，因此阻断问答、答案回写与两阶段重分析尚无桌面真实模型 E2E；离线回归不能替代。
- 未执行未授权的 ComfyUI/cloud-only/mixed 真实生成。
