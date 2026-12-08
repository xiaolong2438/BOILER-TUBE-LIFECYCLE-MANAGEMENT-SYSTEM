# 开发与发布约定

> 本项目是无构建的静态站点：源码即产物，`dist/` 由脚本生成。
> 这份文档记录几条**必须遵守**的约定，避免出现"改了没生效 / 线上跑旧代码"这类难查的问题。

## 1. 改完源码必须同步 dist

```bash
node scripts/sync-dist.mjs          # 同步：复制改动 + 清理 dist 中已删除的文件
node scripts/sync-dist.mjs --check  # 只检查，有漂移时退出码 1（CI/提交前用）
```

同步范围（与 `.github/workflows/deploy-cloudflare-pages.yml` 一致，CI 直接调用本脚本）：

| 源 | 目标 |
| --- | --- |
| `炉管全生命周期管理系统.html` | `dist/index.html` |
| `login.html` | `dist/login.html` |
| `assets/**` | `dist/assets/**` |
| `_headers` | `dist/_headers` |
| `_routes.json` | `dist/_routes.json` |

为什么必须做：`tests/release-artifacts.test.mjs` 会逐字节比对 `dist` 与源码，部署工作流也会校验文件存在性。
手工 `cp` 漏一次，症状是"本地好好的，线上还是旧代码"，极难定位。

## 2. 提交前自检

```bash
node scripts/sync-dist.mjs --check
for t in tests/*.test.mjs; do node "$t" || exit 1; done  # 包含超温模块与既有回归
python tests/run-assistant-browser.py                    # 真实 Edge 助手流程
python tests/run-import-ux-browser.py                    # 真实 Edge 导入流程
python tests/run-prediction-browser.py                   # 真实 Edge 预测流程
python tests/resolve_d1_id.test.py
python -m unittest tests/test_clean_boiler_film_records.py tests/test_clean_overtemperature_report.py
```

## 3. 模型配置的唯一真相是 localStorage

`boiler_llm_config` 是配置真相，表单只是编辑缓冲：

| 函数 | 用途 | 是否读 DOM |
| --- | --- | --- |
| `readLLMConfigFromStorage()` | 读已保存配置（含 `models` 列表） | 否 |
| `getLLMConfig()` | 业务逻辑判断"是否已配置" | 否 |
| `getLLMFormConfig()` | 面板内操作（识别模型、测试连接），允许使用未保存的输入 | 是 |
| `saveLLMConfig()` | 表单 → 存储 | 是（写入） |

**新增功能时不要用 `getLLMConfig()` 去读表单**——这正是之前"刷新后误判未配置"的根因。
INIT 时 `loadLLMConfigToForm()` 负责回填表单并刷新 `#llm-status` 状态文案。

## 4. AI 输出必须可追溯

两条链路、两种处理方式，但都不能让模型数字裸奔：

| 链路 | 处理方式 | 实现 |
| --- | --- | --- |
| 助手分析卡片 | **逐项数值过滤**：每个可检验数值都须匹配证据及单位；一句中一个真数字不能为其他虚构数字背书，标题/建议同样检查 | `parseModelAnalysis` / `isGrounded` |
| 页面深度分析、单管综合分析 | **数值一致性审计**：保留报告原文，列出无匹配证据的值，并明确审计状态 | `auditLLMText` → `auditNumericClaims` |

不得生成整数四舍五入白名单，也不得将普通小数任意缩放成百分比。管码/位置编号中的数字、样本数量不能给壁厚、硬度或寿命主张提供测量依据；日历年份也须来自实际证据。聚合事实保留来源标识、标签、规范单位与分析范围，仍不等于完整的逐主张对象/时点/因果证明。

报告审计区分 `passed`、`failed`、`unknown`、`not_applicable`。证据不足、模块不可用或异常时返回 `ok:false` 与 `skipped:true`，不得显示“校验通过”；无可检验数值的定性报告不冒充已完成数值审计。报告链路继续忽略“建议排查 12 根”这类纯建议数量；助手 insight 维持更严格的全数字过滤，无数字的合理定性建议仍可保留在 advice 中。新增模型入口必须接入审计，并测试 unknown/skipped 调用分支。

本地风险筛查通过 `classifyInspectionFindings()` 区分已确认、否定、疑似及相互矛盾的记录；不得仅凭“裂纹”等词或正常检测记录数量加分，同一源事实不跨分类重复累加。规则保留原句和待核状态，不能宣称等同于专家确认。

测厚/硬度使用严格日历日期及真实日间隔。月/年精度保留原意，不补造日期拟合；同月不同日的测量必须保留，同日聚合须保留关联的原始观察。相关行为回归见 `tests/ai-evidence-facts.test.mjs`、`tests/assistant-numeric-grounding.test.mjs`。

## 5. 多设备并发与覆盖保护

业务数据仍是 `localStorage` 缓存 + KV 云端整包保存。本批采用“最后确认的共同基线 + 本机当前值 + 云端当前值”的三方比较；它是现有存储结构上的过渡保护，不是完整的离线同步协议。不得按客户端时钟判断哪一侧拥有完整数据，也不得默认同键以本机为准。

### 5.1 启动载入（`bootstrapCloudStorage()`）

- `boiler_user_db_local_at` 仅作为本机写入信息，不再授权整包覆盖。
- 每个受保护业务键把实际读取/确认的云端快照与 `updatedAt` 存为 `boiler_cloud_baseline:<key>`；必须深拷贝，避免后续原地编辑修改基线。
- 启动读取本机缓存、已确认基线和云端快照后先比较再决定保存，不把刚读取的云端版本直接作为旧本机包的覆盖依据。
- 独立新增可保留双方；基线明确时可合并不重叠的字段修改。未知基线下的同身份分歧、同字段分歧、删改冲突或重复身份停止自动保存，保留本机和云端副本供核对。
- 本机缓存损坏时先备份原始内容，再采用有效云端数据，不允许“损坏缓存 + 较新时间”上传为空库。基线持久化失败时下次启动保守处理，不能退回按时钟覆盖。
- 并行启动读取在实际消费前复检本页版本，忽略保存 ACK 之前发出的旧 GET。缓存或备份写入失败只暂停相应业务键并保留冲突副本，不中断其他数据初始化；基线持久化失败时清除旧持久基线，防止下次启动误判远端回退。

### 5.2 页面打开后的并发保存（共同基线 + 条件提交）

启动比较只管载入那一刻；页面打开后两端同时编辑必须另有机制：

- `PUT /api/storage/<key>` 支持可选 `baseUpdatedAt`，服务端与 `app_kv.updated_at` 精确比对，
  不匹配返回 `409 { error: 'conflict', updatedAt }`；不传则保持旧的**无条件写入**（其他键兼容）。
- 前端 `cloudStorageWrite()` / `saveCloudValueWithMerge()` 对
  `boiler_user_db`、`boiler_material_library`、`boiler_design_drawings_meta` 使用共同基线和版本条件；首次保存尚无匹配基线时也须先读云端并比较。
- 收到 409 后重新读取云端，与确认基线做三方比较；仅在无歧义时合并并重试，最多 3 次。
  - 事件：优先 `sourceId`，其次 `ts`，最后内容键；更换：`ts` 或旧码+新码+日期+原因。
  - 材料库：`materialKey()`；图纸：`id`。
  - 同一字段两端修改、删除与编辑并发、同身份不同新增以及一侧存在重复身份时，不自动选边覆盖。
  - 冲突信息以 `boiler_cloud_conflict:<key>` 保存本机值、云端值、基线及冲突路径；可通过“导出同步冲突副本”下载双方内容。存储配额不足时仍提示并保留可用内存副本，关页前应导出。
  - 已知基线可识别单边删除；这不等于已有持久删除墓碑。缺基线或身份不可靠时必须停止有歧义的处理，不能承诺全部删除语义均已解决。
  - 连续版本冲突或网络失败保留本机工作；内存排队不等于云端已确认。
- 核心事件仍沿用来源ID/旧 `ts` 等身份，尚无全量 UUID、持久 outbox 或 tombstone；离线关页恢复、身份迁移和记录级修订仍是后续工作。相关回归见 `tests/cloud-baseline-runtime.test.mjs`，不能用定向测试代替最终整合验证。
- 防抖保存和图纸直接保存共用每键串行链，出队读取当前值，基线只记录实际序列化发送并获确认的快照。“清理本机缓存”递增保存代次、取消旧定时器及待保存项；此前排队任务及迟到响应不得继续把空库上传为删除，也不得重新建立已清理的基线。

### 5.3 大值分块（`/api/storage/[key]`）

单张图纸上限 4MB，base64 后远超 D1 单条 SQL 100KB 语句上限，所以对大值按 UTF-8 字节分块：

- 分块行键 `key#v<gen>#pNNN`，主行存 `{__chunked,parts,size,gen}`；
- 写入顺序：先完整写入新代次分块 → 再原子切换主行指针 → 成功后清理旧代次；
  任一分块批次失败只删本代次，旧值仍可读；
- GET 同时兼容新格式与历史 `key#pNNN`，缺块返回 500，不拼半截值；
- 客户端键字符集中 `#` 保留给分块命名空间；
- `tests/storage-chunking.test.mjs` 覆盖往返、清理、缺块、条件冲突、跨批次失败与并发写入。

### 5.4 受热面图纸（元数据 / 内容分离）

- 元数据键 `boiler_design_drawings_meta`（不含 base64），内容键 `boiler_drawing_content:<id>`。
- 启动只拉元数据；旧键 `boiler_design_drawings` 仅在元数据键缺失时读取一次并逐张迁移，
  全部内容上传成功后才写元数据、清理本机旧键。
- 列表缩略图由 `IntersectionObserver` 按需拉取内容；查看器先校验 data URL 为
  `image/png|jpeg|webp` 或 `application/pdf`，再用 Blob URL 渲染。
- 元数据经 `normalizeDrawingMeta()` 校验（id 字符集/长度、类型、字符串截断）后才进入界面；
  卡片改用 `data-drawing-*` 事件委托，不再拼接内联 `onclick`。
- 上传只有在内容键与元数据都确认成功后才提示"已保存"；改名/删除失败回滚并提示。
- 元数据启动同步也使用三方比较。缓存缺失、损坏或包含无效条目时清除旧基线，保留原缓存字节和可用条目；合法 `[]` 保持删除语义，不从旧 legacy 数组复活图纸。
- 旧原图迁移先读取对应内容键：相同内容复用，不同内容停止；缺失时以 `baseUpdatedAt:null` 条件创建，409 后仅复读相同内容才可继续。迁移等待期间重新核对最新列表与版本，全部内容和元数据确认后才清旧缓存。此保护不等于已经实现原图回收事务或持久删除墓碑。

### 5.5 跨设备读取速度（缩略图 / 存在性探测）

- 图纸内容按 id 不可变，而列表卡片只有 130px 高：上传时用 canvas 生成 480px、JPEG 0.72 的缩略图，
  单独存 `boiler_drawing_thumb:<id>`，列表每张卡只下 30–60KB，而不是整份最多 4MB 的原图。
- 进入图纸视图只预载**缩略图**（3 路并发）；原图不再随视图预载——一个系统二三十张图就是上百 MB。
- 查看器先用缩略图占位，原图到达后替换成完整内容；上线前上传的历史图纸没有缩略图，
  在首次打开原图时补生成并回传云端，下次进列表就快了。
- PDF 卡片只显示图标，不下载内容；缩略图键 `Cache-Control: private, max-age=604800`，内容键 1 天。
- `GET /api/storage/<key>?probe=1` 只回存在性与 `updatedAt`（`no-store`）。「同步到云端」用它逐张探测，
  避免为了确认“云端有没有”把整批原图重下一遍；缩略图则只用手头已有内容补齐，不额外下载。

### 5.6 “清理本机缓存”

`clearLocalData()` 只删 `boiler_user_db` / `boiler_user_db_local_at` / `boiler_user_db_backup`，
**不调用 `saveDB()`、不排队上传空库**；已登录云端时提示后刷新重新载入，未登录时明确告知无法恢复。
`tests/local-clear.test.mjs` 锁定该行为。

### 5.7 服务端角色授权

共享 KV、温度写接口和会消耗模型额度的聊天代理复用 `functions/api/auth/_shared.mjs` 的 `authorizeSession()`。角色以当前会话关联的用户表为准；viewer 与未知角色写入返回 403，未登录返回 401，旧 `user`、`editor`、`admin` 保持写入兼容。URL、请求头、请求体中的角色声明及前端测试角色不能提升服务端权限。

自己的密码管理独立验证身份，不与共享数据写权限混为一谈。该保护是现有接口上的角色门禁，尚未实现完整的机组/资源范围授权与全部业务 schema 迁移。相关回归见 `tests/auth-role-authorization.test.mjs`；未核验生产账号分配，也未部署本批变更。


## 6. 超温模块的共享存储与验证

温度数据独立于上述 KV：`/api/temperature/…` 使用 D1 行级记录、乐观版本号和幂等请求 ID。不要调用 `saveDB()` 保存温度记录，也不要把本机草稿当作共享成功。配置版本只追加，更正/作废必须保留操作原因和审计前后值。

- 数据库初始化顺序为 `0001_init.sql`、`0002_temperature.sql`；CI 已显式执行两份文件。新增迁移时必须同步更新部署与保留数据测试，不能只新增 SQL。
- `overtemperature-core-v1.js` 是前后端共用的纯逻辑；编码归一复用 `assistant-core-v1.js`。温度矩阵镜像的结构与主 `matrix` 由测试校验，编码规则变动时应同步更新。
- 原始温度观察不产生时长；已核定超温区间按 `[startAt,endAt)` 合并，未结束事件不计入累计；统计窗口、限值版本及换管边界都要测试。
- 本机静态预览没有共享 API。验证共享能力应使用本地 D1 或隔离 SQLite 测试适配器；不得把模拟接口通过描述为真实云端部署完成。
- 运行 `node tests/overtemperature-core.test.mjs`、`node tests/overtemperature-api.test.mjs`、`node tests/overtemperature-evidence.test.mjs` 和 UI 接线测试；再同步 `dist` 并执行全量回归。
- 测试仅使用明确标注的合成测点和记录，不向生产数据库或用户业务库写验收数据。

## 7. 模块加载与缓存策略

首屏只加载核心模块，其他模块严格按用户操作加载（实现：`assets/app/lazy-v1.js`）：

| 时机 | 模块 |
| --- | --- |
| 首屏 `defer` | `lazy-v1.js`、`app-v7.9.js`、`maintenance-log-v1.js`、`ui-shell-v8.js`、`theme-toggle-v1.js`、`xlsx-export-v1.js`、`report-pro-v1.js` |
| 首屏编码领域核心 | `assistant-core-v1.js`，供编码归一/校验使用；懒加载器复用已就绪核心 |
| 点击助手或分析刷新 | AI 助手界面与分析模块 |
| 打开超温分析/温度证据 | 超温领域、界面与证据模块 |
| 点击超温导入 | `overtemperature-import` 组的导入解析模块 |
| 首次使用时加载 | SheetJS（Excel 导入/导出）、pdf.js（PDF 识别） |

约定：

- 新增助手/超温模块，必须登记到 `lazy-v1.js` 的 `GROUPS` 清单；顺序就是加载顺序，
  `assistant-core` 必须排在最前、`assistant-v1`（接线层 mount）排在最后，
  `overtemperature-core` 加载时会校验 `assistant-core` 已存在（否则抛错）。
- 新增内联 `onclick` 引用的全局函数，不能放在懒加载模块里；否则首次点击可能 ReferenceError。
  确需懒加载时，在 `switchView()` 或对应入口先用 `BTLazy.ensure(...)` 确保就绪。
- `tests/lazy-loader.test.mjs` 校验依赖顺序、按需注入、失败重试与零后台预载；`BTLazy.idle()`仅保留兼容空入口。
- `tests/performance-cache.test.mjs` 验证历史索引、分页结果复用和保存/云同步/原地编辑后的缓存失效；耗时测试不替代浏览器网络与绘制验证。

缓存与路由（`_headers` / `_routes.json` 是源码文件，由 sync-dist 复制进 dist）：

- `/assets/*` 走纯静态边缘服务，不再经过 `functions/_middleware.js`（登录态下也不查 D1）。
  浏览器缓存 `max-age=300, stale-while-revalidate=86400`：5 分钟内零请求，之后后台校验。
- **修改 `assets` 文件内容时建议递增文件名版本**（如 `app-v7.9.js` → `app-v8.0.js`）。
  版本号变化会立即击穿缓存；不递增则最多有 5 分钟的旧副本窗口。
- 入口页 `no-cache`，发版即时生效；`_routes.json` 只把 `/`、`/login*`、`/api/*` 交给 Functions，
  新增需要登录保护的页面路径时必须同步加入 `include`。
