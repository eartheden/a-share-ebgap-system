# PROJECT_STATE · A股股债利差系统

> 更新：2026-11-25 20:20
> 当前档位：小组档（单一数据源改造）
> 当前阶段：Phase 3.1 完成，连板数据接入东财涨停池

## ⚠️ 核心发现：报告审错了副本
报告分析的是 `/Users/liamwang/Desktop/A股股债利差系统`（server.py 1955 行旧版），
真正在跑的是 `/Users/liamwang/WorkBuddy/A股股债利差系统`（2420 行，含全部后续修复）。
两副本已分叉。报告里多数"阻断性 bug"在新副本中早已修复：
- 空库启动：新副本有 existing_tables 守卫，实测通过
- daily_advice 主键：新副本已是 (user_id,date) 复合主键 + 迁移函数
- 静态文件：新副本 404，已拦 .command/.mjs
- purge_expired：新副本 login 调用
- 退潮判定：实测极端大跌判退潮正确
- 缓存锁：新副本已有 _limitup_fetch_lock / _cache_lock
**后续所有改动只针对 WorkBuddy 副本，Desktop 副本视为历史归档。**

## 目标
按用户选定路径 C，处理外部审查报告列出的全部问题，含：
数据完整性、安全加固、前端状态同步、深链接、龙头战法逻辑、
模块拆分（server.py 2210 行）、测试框架搭建。

## 关键决策
- **用户选择 C**（全量含重构），已确认；不再询问范围
- **同步云端**：用户未答，按 2A（只改本地，验证稳了再说）执行
- **成员调度工具当前不可用**（只有 TeamCreate，无 Agent spawn），
  由主理人按阶段纪律直接执行，不伪装成员回传

## 审查报告核验结果（不能全信——报告自身有两次 503）
| 报告结论 | 核验 | 处理 |
|---|---|---|
| 空库启动崩溃（表顺序） | **错**，实测空库 db_init 成功建 11 表，有 existing_tables 守卫 | 不改 |
| 退潮判定不可达 | **错**，实测涨停10跌停80判退潮 | 不改 |
| purge_expired 从未调用 | **错**，login 有调用 | 不改 |
| daily_advice 单列主键冲突 | **真**，多会员同日必 UNIQUE 报错 | 必修 |
| 静态文件黑名单太宽 | **真**，启动.command 含本机路径可下载 | 必修 |
| 深链接 #stock=600519 失效 | **真**，show() 抹参数 + hashchange 未 split | 必修 |
| AI 复核登录后不重试 | **真**，S.booted 锁死 | 必修 |
| 龙头战法跨用户串号 | **真**，zt_picks 查询无 user_id 过滤 | 必修 |
| 换号不清 EB_DRAGON | **真** | 必修 |
| paper.js 乐观更新负 ID | **真** | 必修 |
| XSS 未转义 / CSRF 云端 / 缓存无锁 | **真** | 第二阶段 |
| fundamental 硬编码文案 | **真** | 第二阶段 |
| pages.yml 过期 | **真** | 第二阶段 |
| server.py 单文件 2210 行 | **真** | 第三阶段 |
| 无测试框架 | **真** | 第三阶段 |

## 已完成（带路径）
- Phase 1 三条真修复（提交 98c23c0，已 push）：
  - app.js 深链接参数保留
  - ai.js reset 清 booted
  - auth.js + dragon.js 换号清龙头战法状态
- 服务恢复在线（后台任务 KfaIQT，端口 8899）
- 项目已在 `~/WorkBuddy/A股股债利差系统`（Desktop 原件保留）
- 龙头战法模块已落地（提交 4f77357）

## Phase 2 已完成（带路径）
- 98c23c0 三条真修复（深链接/AI booted/换号清 dragon）
- 9da1bdc 安全加固（stock.js XSS 转义、paper.js 负ID 撤销）
- 0ed172c 文案与配置（fundamental 4 处、index/app 过期文案、pages.yml 废弃）

## Phase 3 已完成（带路径）
- 4f6578e：server.py 2420→687 行，拆出 store/market/ai_core/stock_proxy
- tests/test_core.py 9 单元 + tests/smoke_api.py 12 冒烟，零依赖
- 浏览器全量回归 16 项通过

## Phase 3.1 已完成：连板数据接入东财涨停池（带路径）
用户反馈「连板数据不能显示为未知，要去找数据」。
根因：旧实现只有"连续出现在涨停名单的天数"这一种推断，历史不足就返回 board_known=False，
UI 只能显示「未知」——这不是数据源问题，是从来没接过真实字段。

- **market.py**：新增 `em_pool(kind, day)`，一次接三个东财池子
  - `getTopicZTPool` 涨停池 → `lbc`（连板数）、`fund`（封单额）、`zbc`（炸板次数）、`fbt`（首封时间）、`zttj`（N 天 M 板）
  - `getTopicZBPool` 炸板池 → 炸板率
  - `getTopicDTPool` 跌停池 → 跌停家数（口径比腾讯准，不含 ST 误判）
  - 三池均支持 `date=YYYYMMDD` 回溯历史，实测最近 15 个交易日可取
- **market.py**：`zt_pool_backfill(days=15)` 并发回补历史，情绪趋势从「1 根柱子」变成 15 天
- **market.py**：`dragon_snapshot` 改为以东财池为权威名单，`board_source='eastmoney'`；
  池子挂掉才退回推断并标 `board_source='inferred'`，前端显示「N 板?」而非「未知」
- **market.py**：`dragon_score` 重排因子——封单额 / 封成比成为主因子（真数据），炸板扣分
- **market.py**：`dragon_emotion_label` 加炸板率参数（≥70% 才单独判退潮，40–60% 属高位分歧不误杀）
- **store.py**：`zt_daily` 加 `broken`/`broken_rate`，`zt_picks` 加 `fund`/`zbc`/`fbt`（`_ensure_cols` 迁移）
- **dragon.js**：连板列按真实值渲染（3 板以上高亮、炸板次数角标）、新增封单列、KPI 加炸板率、
  新增连板梯队条形、风险组默认折叠 8 只可展开
- **dragon.css**：表格改 `table-layout: fixed` + 列宽类（原来 auto 布局把"入选理由"挤成三行）
- **tests/test_core.py**：新增 5 项（炸板率、单位换算、封单驱动分数、炸板扣分、无封单不崩），9 → 14 项

实测结果（2026-11-25）：
- 涨停 51 只、跌停 43 只、炸板 30 只、炸板率 37.0%、最高 5 板、情绪「退潮」
- 21 条候选（10 优选 + 11 风险），**连板缺数据 0 条**
- 历史回补 15 个交易日，`broken_rate` 全部有值
- 单元测试 14/14、接口冒烟 12/12、浏览器 unknownCount = 0

数据口径说明：涨停家数用东财池（不含 ST），比腾讯扫描的 67 少 16 只——
那 16 只全是 ST 股，`_limit_board` 把它们按 5% 阈值判涨停，实际涨幅 10%+，是原有的误判。
本次未改 `_limit_board`（市场情绪页仍用腾讯口径），只在龙头战法页注明差异。

## 下一步（≤3 条）
1. 决定云端同步时点（用户未答，默认验证稳后再上）
2. 观察一段时间确认服务稳定
3. 若用户要求，可把东财池口径下沉到「市场情绪」页，统一两处涨停家数

## 待决策
- 云端同步时点：推荐验证全过后一次性上线（用户未答，按此执行）
- 市场情绪页是否改用东财涨停池口径（会让涨停家数 67 → 51，需用户确认）
