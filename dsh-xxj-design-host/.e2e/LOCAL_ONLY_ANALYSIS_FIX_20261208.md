# local-only 商品理解修复与候选 Schema 整改

日期：2026-12-08

## 真实问题

桌面 Session `session-9994911c-3e43-44e8-bc24-59e291abd673` 中，用户选择“不允许，仅使用本机流程”。任务 `agent_task_b03025461b93259842b2fd2b` 已保存：

- revision 5，phase `analysis`；
- `cloudProcessing=false`、`budgetCny=0`、`privacyAcknowledged=true`；
- 平台答案为淘宝；
- 源图 SHA-256 `d1433b5ac12962436b40679e4c6c628767aae9f719e9367908f99291e3e44a78`。

随后 `analyze_agent_products` 两次返回：

```text
AI product understanding requires explicit cloud processing authorization
```

同时，模型在候选结构上连续失败：Host 只声明 `candidate: {type:"object", additionalProperties:true}`，核心却执行严格 Zod Schema，导致模型猜测 `products`、`evidence`、字符串 observations 等错误结构。

真实日志共 11 次工具错误：intake 3 次（2 次 `PATH_REFUSED`、1 次附件 ID 格式错误），analyze 8 次（6 次 `INVALID_INPUT`、2 次授权错误被泛化为 `INTERNAL_ERROR`）。因此“大量工具报错”不是单一授权问题，还包括路径/附件 ID 误用和候选 Schema 不可见。

## 根因

1. native-session candidate 由当前 DSH 模型看图后提交，不调用插件的 LLM/附件接口，但 Host 统一标记 `source:'ai'`。
2. 核心把所有 `source:'ai'` 都视为插件发起的云处理，强制 `cloudProcessing=true`。
3. local-only 被同时用于“禁止云端生图”和“禁止当前会话理解”，语义混淆。
4. 候选 Schema 未暴露给模型，错误信息虽为 `INVALID_INPUT`，但模型无法从工具声明得知完整结构。

## 修复

- 新增受信来源 `source:'native-session'`，仅 Host native resolver 可产生；candidate 仍不能自行填写 source。
- native-session 理解要求 `privacyAcknowledged=true`，不要求 `cloudProcessing=true`。
- 插件/dsh-llm 发起的视觉理解与自动分组要求已确认的图片处理选择；`cloudProcessing` 仍只授权后续云端图像生成。
- native-session 与 dsh-llm 使用同一图片处理授权语义，避免切换模式后复现；云端 Provider 的 `allowCloud`、上传许可与预算检查保持独立。
- local-only 保持 `cloudProcessing=false`、`budgetCny=0`，不能借分析通过伪报云授权。
- 云端图像 Provider 的授权、预算、隐私与 mixed/cloud-only 门禁未改动。
- `analyze_agent_products` 暴露完整、DSH 支持的 candidate JSON Schema，并添加字段说明。
- 技能补充严格 candidate 示例、附件 ID 规则和错误处理步骤，减少盲目重试。
- 授权错误稳定映射为 `AUTHORIZATION_REQUIRED`，不再显示泛化 `INTERNAL_ERROR`。
- 修正 `group_agent_images` 描述：dsh-llm 模式不再提示调用不存在的 `get_agent_source_images`。

## 回归

- 核心理解专项：14/14，0 fail、0 skip。
- Host native-session、vision、errors 专项：41/41，0 fail、0 skip。
- Host registration 专项：25/25，0 fail、0 skip。
- Host 全量（local-only 修复后）：196/196，0 fail、0 skip；最终生命周期修复后为 205/205。
- 最终统一语义核心全量：566/566，0 fail、0 skip（`native-regression/core-local-only-unified-final.log`）。
- 完整 Host `dsh-llm + local-only` 回归：1/1，可到达 `sku-confirmation`，`cloudProcessing=false`、`budgetCny=0` 保持不变。
- 独立复审：GO，P0=0、P1=0。
- 新增覆盖：
  - native-session + local-only 可到达 `sku-confirmation`；
  - native-session 仍需隐私/处理选择确认；
  - dsh-llm 理解与分组在未确认处理选择时于模型调用前失败；
  - dsh-llm 理解与分组在 local-only 下可执行，但不授权云生成；
  - candidate wire Schema 与严格核心 Schema 一致，无 DSH 不支持关键字；
  - 伪造受信字段继续失败关闭。

## 桌面续跑步骤

1. 通过官方插件管理器更新 Host，重启 DSH Desktop，新建标准模式 Session。
2. 上传同一张碎花蝴蝶结发夹图，选择“不允许，仅使用本机流程”和“淘宝”。
3. 确认 `intake_agent_images` 使用 `sha256:<64 位小写十六进制>` 附件 ID，不再复制到工作区绕过路径白名单。
4. `group_agent_images` 显式提交真实 sourceImageId；`update_agent_requirements` 保持 `cloudProcessing=false`、`budgetCny=0`。
5. `analyze_agent_products` 按工具声明的完整 candidate Schema 提交，预期进入 `sku-confirmation`。
6. 若继续样张与生产，只使用本机 ComfyUI；任何云生成请求都应被拒绝。

## 边界

- local-only 不保证离线推理：当前 DSH Session 模型本身可能由远程 Provider 提供。
- 已有任务 `agent_task_b03025461b93259842b2fd2b` 的状态与 revision 未修改，可在更新插件并重启后从 revision 5 继续。
- 本次只修复商品理解授权与候选契约，不代表样张、生产或完整交付已验收。
- 已使用真实失败日志中的候选进行不落盘重放：原任务保持 revision 5，修复后的内存转换得到 revision 6、phase `sku-confirmation`、`source='native-session'`、`cloudProcessing=false`。该重放没有保存任务状态，不能替代真实桌面续跑。
- 真实桌面续跑仍需用户操作，不能用离线回归或重放替代。

## 证据

- `native-regression/desktop-local-only-20261208.jsonl`：真实 Session 解码日志。
- `native-regression/host-final-lifecycle-and-local-only.log`：最终 Host 全量回归，205/205。
- `native-regression/core-local-only-unified-final.log`：最终核心全量回归。
- `native-regression/host-local-only-pack.json`：最终 Host 打包清单。
