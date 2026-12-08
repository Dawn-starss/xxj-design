# Sharp 同进程冲突回归证据

日期：2026-12-07

## 根因

xxj-design 核心此前依赖 `sharp@0.34.5`（libvips 8.17.3），DSH Desktop `0.2.2-rc.5` 的官方附件存储依赖 `sharp@0.35.5`（libvips 8.18.7）。两者在同一 Windows 宿主进程中加载不同原生附件模块时，后加载者失败。

使用 DSH 自带 Electron/Node 运行时复现：

```text
plugin 0.34.5
DSH_AFTER_PLUGIN undefined Could not load the "sharp" module using the win32-x64 runtime
ERR_DLOPEN_FAILED: The specified procedure could not be found.
...\sharp-win32-x64-0.35.5.node
```

反向先加载 DSH Sharp 0.35.5、再加载插件 Sharp 0.34.5 则成功。这解释了用户此前的对照实验：启用插件时图片上传与其他插件更新失败，关闭插件后恢复。

## 修复

- 核心 `sharp` 固定为 `0.35.5`，与当前 DSH Desktop 自带版本一致。
- 更新 `package-lock.json`，所有 Sharp 平台可选依赖锁定为 0.35.5。
- 将 3 处 `sharp.*` 类型引用改为新版本导出的 `Sharp`、`Metadata`、`OverlayOptions`。
- 方向评分绑定测试复用同一份源图字节，消除 PNG 编码器版本变化导致的测试夹具漂移；生产哈希校验未放宽。
- 新增包契约测试，防止 Sharp 版本再次漂移。

## 验证

1. 同一 Electron/Node 进程，两种加载顺序均成功：

```text
plugin 0.35.5
dsh 0.35.5
plugin-render 92
dsh-render 92
```

2. 同一进程先加载插件 Sharp，再调用 DSH 官方 `saveImageFile()` 与 `readImageFile()`：

```text
pluginSharp: 0.35.5
attachmentSave: passed
attachmentRead: passed
mediaType: image/jpeg
width: 1773
height: 2364
bytes: 450486
```

3. 核心 typecheck/build 通过。
4. 核心全量：552/552，0 fail，0 skip（`native-regression/core-full.log`）。
5. Host 全量：552/552，0 fail，0 skip（`native-regression/host-full.log`）。
6. 官方插件管理器 `dsh plugin --profile desktop list` 正常返回 17 个包，包括 xxj-design Host 与 preset。
7. 桌面宿主进程重新启动后，仅加载 `sharp-win32-x64-0.35.5.node` 与 libvips 8.18.7，不再加载 0.34.5/8.17.3。

## 边界

- 本轮没有修改 DSH 安装、Sharp 二进制、活动 profile 或插件管理器锁。
- 桌面 GUI 自动化工具在修复后仍出现 Windows `surface_replaced`，因此尚未重新完成一次人工可见的附件按钮上传；上述官方附件保存/读取验证与用户此前对照结果共同确认底层冲突已消除。
- 阶段 2 原生 Session 完整视觉理解 E2E 仍单独验收，不把本回归证据当作完整阶段验收。
