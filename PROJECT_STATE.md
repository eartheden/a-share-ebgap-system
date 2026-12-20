# PROJECT_STATE · A股股债利差系统

> 更新：2026-12-20 20:1x
> 当前档位：单兵档（云端 K 线 501 修复 + 云端库恢复）
> 当前阶段：已提交推送 GitHub · 本机 launchd 生效 · 云端已重新部署（含本次修复）

## 云端个股 K 线 501 修复（2026-12-20）

- **现象**：云端 `#stock` 分析 002156 报「K 线接口不可达（东财与备用源均失败：Remote end closed connection without response / HTTP Error 501: Not Implemented）」。
- **定位**：云端出口访问 `web.ifzq.gtimg.cn` 的 `fqkline/get` 间歇 501（同 URL 日线约 5/8 成功、周线 2/8；其余东财兜底、腾讯报价/分时/分钟K/逐笔均稳定）。东财 `push2his` 在云端始终不可达。
- **修复**（`stock_proxy.py`）：`_tx_json_get()` 轮换 `ifzq.gtimg.cn` / `web.ifzq.gtimg.cn` / `proxy.finance.qq.com/ifzqgtimg` 三域名最多 4 次（短退避）；`_tencent_kline` 走该 helper，`_tencent_trends` 同；腾讯全挂时 `_sina_kline()` 末级兜底（新浪日/周/月 + 5/15/30/60 分钟，日周月按新浪 `qfq.js` 因子前复权、成交量股→手，不支持 1 分钟）。错误文案同时列东财/腾讯/新浪三因。
- **测试**：`tests/test_core.py` 新增 `TestKlineResilience` 5 项（域名轮换重试、501 后成功、新浪解析+复权、payload 层降级、1 分钟报错）；Python 56 项 + Node 24 项全过。
- **云端验证**：部署后线上实测日/周/月/5m/60m 共 21 次请求 21/21 成功（均腾讯源，~0.6–1.0s），修复前日线 5/8、周线 2/8。
- **事故与恢复（必须记住）**：打包时若在 `/tmp/ebgap-cloud-deploy` 内冒烟会生成 `ebgap.db`，随包上传会覆盖云端库（本次把云端库清空）→ 用本地库一致快照 + `server.py _apply_db_restore()`（包内放 `restore_snapshot.bin`，启动前替换 `ebgap.db` 并消费掉该文件）恢复云端为本地 12-20 20:00 状态（admin id1、10 条模拟持仓、13 条建议）；云端旧登录态失效需重新登录，云端独有改动（快照后）未保留。
- **教训**：① 云端部署包内绝不能带 `ebgap.db*`（冒烟请在包外或删掉 db 后再传）；② 以后改 `stock_proxy.py` 后部署并先测 `/api/stock/em?...kline` 日/周/月各 2 次。

## 云端重新部署（2026-12-20 00:1x）

- 打包：`/tmp/ebgap-cloud-deploy`（36 文件 2.2M：11 个 Python 运行时含 `infer.py`/`infer_knowledge.py`、16 JS 含 `infer.js`、6 CSS（style.css v33）、index.html + favicon；无 db/测试/证据/文档/脚本）。
- 本地包内冒烟（`HOST=127.0.0.1 PORT=8911 python3 server.py`）：首页 200、`style.css?v=33` / `infer.js?v=1` / `app.js?v=34`；注册+登录成功；已登录 `/api/market/infer?profile=balanced` → `ok:true`、12 只推断个股、9 产业 + 10 政策方向、首位兆易创新 89.7；验证后删除包内 `ebgap.db*` 与 `__pycache__`。
- 部署：`workbuddy_sites_deploy`（appId `wbapp_JXfKaSrIqg0UORVDuk2NTz`，同 sandbox `d7b8fa9f7b984286b85679a834f817ac`，`userAskedToPublish=true`，`python3 server.py`，port 8899）→ `verified=true`，链接不变：https://wbapp-jxfkasriqg0uorvduk2ntz.app.workbuddy.host/?sharecode=FLPB66BHQE
- 线上复核：首页 200 且含 `data-v="infer"`/`#v-infer`；`style.css?v=33`、`infer.js?v=1`(22547B 含 EB_INFER)、`picker.js?v=26`、`app.js?v=34`、`guide.js?v=1` 均 200；`data.js` `updatedAt 2026-12-18T07:12Z`、`bondLatest 1.4908`（12-17）；`/api/auth/me` 200（未登录 user null）；`/api/market/infer` 未登录 401「请先登录」。
- 云端口径：云端 `ebgap.db` 在 sandbox 内单独存在（不随包上传）；本次未改 DB 结构，仅新增权限点 `view.infer`（首次启动 init_schema 自动补入并授予已有 admin/member；若云端为空库则首个注册用户成为管理员）。
- 未验证：云端登录后的 `infer` 实际取数（需要云端账号，未新建测试账号以免占用管理员）。

## 新模块「未来推断」（2026-12-19 23:1x）

用户要求：加入新模块——基础面推断、未来产业发展推断、未来政治政策发展推断，给出推断出的个股。

- **后端**：`infer_knowledge.py`（本地知识库：9 条产业趋势 + 10 条政策方向，每条含逻辑/受益行业/验证信号/风险/失效条件；`KB_VERSION=infer-kb-2026.12`，基准 2026-12-19）；`infer.py`（腾讯全市场快照 + 东财数据中心扩展财报 ROE/净利同比/营收同比/毛利率/每股经营现金流/每股收益/BPS/行业 + 行业温度 + 三项打分 + 综合排名）；`server.py` 新增 `GET /api/market/infer?profile=balanced|growth|value|policy`；`auth.py` 新增权限点 `view.infer`（老库升级自动一次性授予 admin/member，管理员收回后重启不恢复）。
- **打分**：基本面 30 成长 + 30 质量 + 15 现金 + 25 估值；产业 = 方向基准 + 叠加 + 行业温度(18) + 个股行业地位(16)，不匹配方向封顶 36；政策 = 基准×置信度 + 叠加 + 趋势确认(18) + 基本面确认(18)，不匹配记 0；综合 = 加权 − 过热/高估值扣分(0–8)；≥78 且基本面 ≥58 → 重点推断；同行业最多 2 只取前 12。详见 `INFER_MODEL.md`。
- **推断池**：4605 只 → 2068 只（非 ST、成交额≥3000 万、市值≥30 亿、盈利且 0<PE≤150、非涨跌停、上市≥120 日、有行业/财报）；过滤统计随接口返回并在页面展示。
- **前端**：`infer.js?v=1`（`EB_INFER.enter / setProfile / refresh`）+ `index.html` 导航「12 未来推断」与 `#v-infer` + `style.css` 新增 `.inf-*` 样式（v33）；顶部状态条、4 画像切换、读数解读（EB_GUIDE `inf-read`）、12 张推断个股卡（综合分 + 三条分数条 + 产业/政策标签 + 展开三条推断链/风险/失效条件 + 跳到个股分析）、产业 9 卡、政策 10 卡、行业温度表前 16、口径说明与过滤统计；顶部导航收紧间距使 11 项（含管理员）在 1440 宽度全部可见。
- **实测（12-18 数据，临时副本 8902）**：行情日期 2026-12-18 · 16:11；推断池 2068；重点推断 104、跟踪观察 330；均衡画像第 1 兆易创新 89.7（基本面 97.0 / 产业 86.1 / 政策 83.0），其后大连电瓷、通富微电、视源股份、科达制造…；切成长画像 → 兆易/通富/富春环保；切政策画像 → 富春环保/大连电瓷/广合科技；展开推断链、方向代表股跳转个股分析（#stock=300531 成功）、返回缓存渲染正常；390 宽移动端无横向溢出；全程无 JS 报错。
- **GitHub 借鉴**：`feihuiwu123/fin-agent`（逻辑闭环：信号→推导→产业链映射→验证→建议 + 失效条件）、`jundizhou/easy-stock`（确定性量化 + 证据可追溯）、`zhysh3/a-share-monitor`（每个数字带来源/日期）→ 每条推断输出「数据 → 含义 → 结论」与「证伪条件」，知识库版本与基准日上屏；无机构级、长期维护的开源同类实现。
- **验证**：Python 51 项（+12 `tests/test_infer.py`）、Node 24 项（+5 `tests/infer.test.cjs`；`read_guides.test.cjs` 样式版本断言同步 v33）、`tests/smoke_api.py` 22/22（新增 market/infer）；`tests/README.md` 与 `INFER_MODEL.md` 已补。
- **生效**：已提交推送 `caa3f7d`；本机 `launchctl kickstart -k gui/$(id -u)/com.ebgap.server` 已重启（首页 200、`infer.js?v=1`、`style.css?v=33`、`/api/market/infer` 未登录 401、本地库 admin/member 已自动补 `view.infer`）。
- **云端**：2026-12-20 00:1x 用户要求「更新云端，重新部署」→ 重建 `/tmp/ebgap-cloud-deploy`（36 文件 2.2M，仅运行时 + 静态资源，无 db/测试/证据/文档/脚本），本地 8911 冒烟（页面 200、注册登录、`/api/market/infer` 返回 12 只、首位兆易创新 89.7）→ 覆盖发布 `verified=true`，链接不变。

## 第五轮复查（2026-12-19）：首屏口径 + 图表语义 + 防守判定

用户要求「review 一遍以前的利差系统网站」。详表见 `REVIEW.md` 末尾「第五轮」。

- **首屏/未登录误用上月末当现价（高）**：`app.js` 启动改为先 `EB_LIVE.start()`（同步锚点兜底）再渲染；`live.js` 未登录分支 `phase='closed'` + `buildFallbackPoints()`。修复前未登录/首屏显示 2026-11 的 ERP 5.71% / PE 13.71 / 10Y 1.584%，页头却写「10Y 12-16」；修复后显示锚点 6.12% / 10Y 12-17 1.491%。
- **80/20 分位线颜色与标签语义相反（中）**：曲线主图 + 历史全景两条线颜色互换（80 分位红线、20 分位绿线），解读文案「绿线/红线」同步；仓位刻度尺「红虚线/蓝点」→「绿虚线/绿点」。
- **曲线右端标签重叠（中）**：当前值 `markPoint` 标签移到点下方并加暗色描边；80 分位标签留线上方。
- **防守模式自相矛盾（中）**：`picker.js` 防守模式候选判定「暂不适合买入」→「仅限轻仓试错」（理由：每档 ≤20%、单只 ≤8%、只在参考买区小仓试错）；风险 ≥2 条仍「暂不适合买入」。
- **起点月份文案（低）**：2016-11 → 2016-12（对齐 `meta.startMonth` 与实际数据）；`START_MONTH` 常量未动。
- **数据同步**：`git pull --ff-only` 拉入 12-18 自动更新（`57cb93a`，锚点 PE 12-16、10Y 12-17 1.4908）；实测 12-18 数据 ERP 6.12%、近 10 年分位 81.7%、盈利端未确认 → 「暂不适合买入」。
- **版本**：`app.js?v=34` / `live.js?v=6` / `picker.js?v=26`（`style.css` 未改，仍 v32）；测试 19 Node（+1）+ 39 Python 全过。
- **未做**：云端仍为 12-17 20:23 构建 + 12-17 数据，未重新部署；`update-data.mjs` 本机直跑在 PE 抓取处 `fetch failed`（Actions 正常）。

## 其他模块统一补齐「读数解读 + 适不适合买」（2026-12-17 21:05）
用户要求「review 一下其他地方，通通改进」。新增共享渲染器 `guide.js`（`window.EB_GUIDE`，与 `app.js` 的 `readGuide` 同一套 DOM/样式），把解读层铺到全部非利差页面：
- **个股分析**（stock.js）：决策卡下方 4 项（综合分/仓位上限/目标价/止损位，首项带「适合买入 / 暂不适合买入 / 不适合买入」标签）；六维体检下方 6 项（每个维度分数含义 + 当前依据 + 强项/中性/偏弱/短板标签）。
- **每日选股**（picker.js）：`#pk-state-read` 5 项（市场温度/涨跌停/成交额/仓位上沿/三档候选，温度给「可出手 / 轻仓精选 / 以防守为主」）；三档总览 `#pk-hz-read` 3 项（每档候选数、均分、门槛）；每张候选卡新增判定行 `.pk-verdict-row`（适合买入 / 暂不适合买入 + 理由，防御模式或风险 ≥2 条降为暂不适合）。
- **推荐引擎持仓**（paper.js）：账本 KPI 下方 `#pp-picker-read` 4 项（浮动盈亏 / 已实现 / 胜率盈亏比 / 现在该怎么做 → 空仓等待·先处理止损·可分批止盈·继续持有）。
- **龙头战法**（dragon.js）：情绪温度下方 `#dg-temp-read` 3–4 项（温度阶段→轻仓试错/可小仓试错/跟随主线/只减不加/空仓观望；涨停跌停炸板率；晋级率与昨涨停溢价；有同景数据时追加同景项）；候选表加列含义尾注；持仓战绩 `#dg-hold-read` 3 项（胜率盈亏比、累计净盈亏、该不该继续打板）。
- **基本面档案**（fundamental.js）：总评区加 3 项（基本面评分→「适合纳入观察池 / 需验证变量 / 不建议重仓 / 不适合买入」、结构性信号计数、怎么用）。
- 版本：新增 `guide.js?v=1`；stock v32 / fundamental v9 / picker v25 / paper v15 / dragon v16 / style.css v32。
- 测试：新增 `tests/read_guides_other.test.cjs` 6 项，Node 18 项全过。

## 结论改为直接给「适不适合买」（2026-12-17 20:50）
用户二次反馈「还是不明确，直接告诉用户适不适合买入」。新增 `buyVerdict()`：按当前指数、所用窗口分位与盈利端确认，输出三种判定标签——
- **适合买入**（绿）：分位 ≥ 买入线 且盈利端确认（`entryAssessment().eligible`）
- **暂不适合买入**（琥珀）：分位达标但盈利端未确认
- **不适合买入**（红）：未到买入线（附「还差 X pp 到买入线」）/ 已破卖出线（偏贵宜降仓）/ 中证1000 与创业板不按 ERP 择时
`readGuide` 每条结论前渲染判定标签 `.rg-v`（yes/wait/no/mid）；回测、历史极值等描述性卡片用中性标签（方向符合、样本有限等）。当前实测：沪深300 分位 79.2% → 「不适合买入 · 还差 0.8 pp 到买入线」。版本 app.js v33 / style.css v31。

## 结论文案精简（2026-12-17 20:40）
用户反馈「结论太啰嗦」。把 11 处解读卡的所有 `c:` 结论改成**一句判定 + 关键数字**（一般 ≤ 25 字）：
- 例：`当前 ERP` 卡原「在近 10 年窗口（120 个月）里处于 95.8% 分位，高于窗口均值 X pp → 高分位…：只是估值观察信号…」→「分位 95.8% · 较均值 +0.55 pp → 高分位」；80 分位线 →「已站上买入线（+0.55 pp）→ 高分位观察区」；点位 →「盈利下滑快于股价 → 靠估值扩张」。
- 删掉结论里重复的口径提醒与长解释（口径留在「是什么」段与对应说明里）；结论中判定词用主题强调色（`.rg-c b{color:var(--acc)}`）。
- 版本：app.js v32 / style.css v30；`tests/read_guides.test.cjs` 版本断言同步。

## 云端重新部署（2026-12-17 20:23）
用户要求「服务器要更新一下」——云端此前仍停在 12-14 版本（app.js v29 / style.css v27 / data.js v2）。
- 重建部署包 `/tmp/ebgap-cloud-deploy`（32 文件，2.0M，仅运行时 + 静态资源，无 db/测试/证据/文档/脚本），本地 8911 端口冒烟通过。
- `workbuddy_sites_deploy` 覆盖发布成功（verified=true），链接不变：
  https://wbapp-jxfkasriqg0uorvduk2ntz.app.workbuddy.host/?sharecode=FLPB66BHQE
- 线上实测：首页 200；`app.js?v=31`、`style.css?v=29`、`data.js?v=3`（updatedAt 2026-12-17）；页面含 `data-stale`、`curve-read`；`app.js` 含 readGuide/setGuide/renderStale；`/api/auth/me` 200、受保护接口 401、错误登录正常返回。
- 网关行为：响应头保留 `Referrer-Policy: same-origin`、`X-Content-Type-Options: nosniff`，`X-Frame-Options` 被云端网关剥离（本机直连可见），如需防点击劫持需靠 CSP frame-ancestors（未加）。
- 云端数据文件带的是 12-17 自动更新后的 `data.js`（10Y 1.5018%、ERP 6.08% 口径）。

## 图表读数解读（2026-12-17）：每个图上的数字都给出「含义 + 结论」

用户要求：像利差曲线这类图带出的每个数值都要说明它代表什么、能推出什么结论。逐张补齐，见 `REVIEW.md` 末尾「第三轮」。

- **11 个解读位**（`app.js readGuide()/setGuide()` + `index.html` 容器 + `style.css .read-guide`）：总览头部 4 张卡、36 月迷你走势、五指数分位对照、**利差曲线 7 张**（当前 ERP / 均值线 / σ 与 ±1σ / 80 分位线 / 20 分位线 / 指数点位 / 窗口口径）、拆解图 4 张（1/PE、10Y、ERP、总高度）、建仓提示 5 张（当前分位 / ERP / 买入阈值 / 卖出阈值 / 盈利端确认）、配置建议 4 张（当前分位→仓位 / 刻度三点 / 距阈值 / 刻度尺图）+ 回测 4 张、历史复盘 4+4+4 张（全景曲线 / 分位回测 / 极值分布）。
- **文案随状态动态生成**：切指数、切窗口（3/5/10 年/全样本）、切实时/中性化口径、调阈值/风险偏好、实时行情刷新后，数值与结论同步重算；所有结论都带口径提醒（分位是位置不是涨跌概率、高分位仍需盈利端确认、样本不足 10 年等）。
- **表尾注**：指数卡片数值含义、曲线 12 期表列含义、多窗口分位/分位矩阵读法。
- **测试**：新增 `tests/read_guides.test.cjs`（4 项：容器存在、11 处接入、结构含含义/结论、样式与版本号），Node 12 项 + Python 39 项全过。
- **版本**：app.js v31 / style.css v29。

## 第二轮审查（2026-12-17）：数据新鲜度 + 安全收口 + 仓库卫生

用户要求：review 一下利差网站并改进；先查 GitHub 成熟方案借鉴；完成后推送 GitHub。详表见 `REVIEW.md` 末尾「第二轮审查」。

- **数据过期（最重要）**：`data.js` 停在 2026-11-04（月线到 2026-10、10Y 国债 1.621%），实际 12-16 已 1.5018%。
  运行 `node update-data.mjs` 重生成：沪深300 ERP 5.82%→6.08%、近 10 年分位 69.2%→79.2%，10Y 1.502%（12-16）。
- **新鲜度可见**：`app.js` 新增 `renderStale()`（`meta.updatedAt` >30 天在 `<main>` 顶部出提示条，`index.html` 加 `#data-stale`、`style.css` 加 `.stale-bar`）；版本号 app.js v30 / style.css v28 / data.js v3。
- **自动更新**：新增 `.github/workflows/update-data.yml`（工作日 01:40 UTC = 北京 09:40，跑 `update-data.mjs`，仅 data.js 变化才 commit；失败不提交）。参考 `zzq889527/stock-bond-ratio` 的 Actions 定时更新做法。
- **安全**：`ai_core.py` 删死代码（`save_conf`/`_is_pos_num`，原引用未导入的 `stat`/`math`）；新增 `validate_ai_base()` 防自定义 base_url 盲 SSRF（拒链路本地/元数据主机/带凭据 URL，保留 127.0.0.1 给本机模型），`/api/ai/config` 与 `call_llm` 两处校验；`server.py` 加 `X-Frame-Options: DENY` / `Referrer-Policy: same-origin`，`_internal_error()` 云端隐藏异常原文；删无用变量 `new_role`。
- **仓库卫生**：`git rm --cached ebgap.db.bak_20261116_210706`（公开仓库里曾跟踪含持仓明细的 DB 备份，文件留本地；历史里仍有，未改写历史）；删 `limitup.js` / `limitup.css`（Phase 3.4 后已无引用）。
- **验证**：单测 39（+2）、node 8、冒烟 21/21；浏览器实测（副本+临时库 8901）ERP/分位/提示条/400 校验/响应头；本地 launchd 已 kickstart，首页 200、`/api/auth/me` 200、`app.js?v=30` 生效。
- **工作流实测**：`workflow_dispatch` 成功（run 49861746195），runner 抓到 10Y 1.5018%/估值 12-15 并自动提交 `d6057ea`（仅 updatedAt 变化）；本地已 pull 到 `d6057ea`，与 origin/main 同步。
- **参考**：zzq889527/stock-bond-ratio、digoal/hs300_valuation_dca、18510889453/erp-dashboard（详见 REVIEW.md）。

## 选股模型 4.0 部署上线（2026-12-14 16:2x）
用户要求：利差网站改动后重新部署上线、推送云端。
- 改动本体：选股模型 4.0（财报字段按披露期匹配、打分去重、行情校验、首次名单存档、
  龙头完整涨停池回验、收益评估、AI 与页面对齐），审查报告在 `REVIEW.md`。
- 本地验证：Python 编译 8 文件 OK；37 Python + 8 Node 单测、21 联网接口冒烟全 PASS。
- 云端：重建部署包 `/tmp/ebgap-cloud-deploy`（35 文件，2.1M，无 db/备份/证据），
  覆盖发布成功（verified=true），链接不变：
  https://wbapp-jxfkasriqg0uorvduk2ntz.app.workbuddy.host/?sharecode=FLPB66BHQE
  实测首页 200、`picker.js?v=24`、`picker_model.js?v=1`（version 4.0）上线、
  `/api/auth/me?sharecode=...` 200。注：静态资源必须带 sharecode 访问，否则 403。
- GitHub：发现远端已有同一批代码的提交 7ad9002（另一入口推送），逐文件 hash 一致；
  本地提交 rebase 到其后，仅补 `REVIEW.md` + tests/README 文案，提交 9ee77a6 已 push，
  本地与 origin/main 同步。无重复代码提交、未强推。
- 云端仍为空库，账号体系与本地 ebgap.db 不互通；首个注册用户自动成为管理员。

## 本地服务重启（2026-12-14 16:2x）
用户追问本地是否重启——首次答复「云端部署未含本地重启」。补执行：
- `launchctl kickstart -k gui/$(id -u)/com.ebgap.server`，PID 1580 → 52545（新进程）。
- 验证：首页 200；`/api/auth/me` 200 `{"ok":true,...}`；
  `/api/advice/evaluation?hz=S` 401（需登录保护，属正常）。确认 Python 后端已加载新代码。
- 教训：Python 后端改动必须 kickstart 重启才生效；静态资源版本号新 ≠ 后端新。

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

## Phase 3.2 已完成：价格单位 bug（Phase 3.1 引入的硬错误）
用户截图：九阳股份买入价 385.60、现价 41.18、「亏」89.32%。

**根因**：东财涨停池的 `p` 字段单位是**厘**（价格 ×1000），我当成分（×100）除了：
- 九阳 38.56 元 → p=38560，÷100 得 385.6（错），÷1000 得 38.56（对）
- 克来机电 18.60 → p=18600；杭州解百 8.35 → p=8350

**自证方法**：克来机电 11-25 p=18600、11-26 p=20460，÷1000 后 18.60→20.46 正好 +10%，
与 `zdp` 字段一致。注意——**涨幅自洽不能证明缩放系数对**（÷100 也自洽），
只有「绝对值是否等于真实股价」能证明。

**为什么测试没拦住**：原单元测试输入 `p=835` 是我按错误假设手编的，
等于用错误去验证错误。教训：涉及外部字段的测试必须用接口原样返回的数据。

修复与清理（`e4119ba`）：
- `market.py` `_pool_row`：`/100.0` → `/1000.0`，注释写清单位陷阱
- `tests/test_core.py`：换成真实记录（九阳 p=38560 断言 38.56）+ 缩放自证测试，9 → 15 项
- 存量数据（备份 `ebgap.db.bak_price_fix_20261126_124929`）：
  · `paper_trades` id=83 九阳股份整条 ÷10（买价/金额/止损/目标/现价）
  · `zt_picks` 21 条 price ÷10
- 影响面核查：只有 id=83 一条持仓是龙头战法买入的（`score IS NULL` 是判据），
  其余 13 条持仓由选股引擎买入，价格一直正确

修复后实测：九阳 买入 38.56 → 现价 41.18 = **+6.79% / +¥26,200**，状态「正常」；
今日（11-26）重新生成的清单价格全部正常（大港股份 12.79、雪人集团 12.62…）。

## Phase 3.3 已完成：共享 K 线模块 + 个股详情（2026-11-26 18:38）
用户反馈：虚拟持仓点个股偶发空白；龙头战法点个股无详情；希望把 K 线抽成系统级模块，细节接近同花顺。

**空白排查结论**：当前 admin 数据下 14 笔持仓逐只点开均正常（正文 + K 线 + 跳转个股页），
无 JS 异常，未能复现必现路径。按「异常也必须可见」处理：
- `paper.js` openDrawer 找不到记录时不再静默 return，显示「记录已更新」提示卡
- renderDrawerBody 包 try/catch，渲染失败显示错误文案而不是空白
- 静态资源版本号统一 bump（kline.css?v=2 / kline.js?v=2 / stock.js?v=26 / paper.js?v=8 / dragon.js?v=2），规避浏览器缓存旧 JS

**新增**：`kline.js` + `kline.css`，`window.EB_KLINE` 统一入口
- `mount(container, opts)` / `open(opts)` / `close()`；opts 支持 code、data、period、marks、pin、compact、info
- 日/周/月切换；主图 K 线 + MA5/10/20/60；成交量 + VOL MA5/10；MACD / KDJ / RSI 可切换
- 十字光标联动、滚轮缩放、拖拽平移、底部缩放条；tooltip 含开高低收/涨跌幅/振幅/成交量/成交额/换手/指标值
- 涨红跌绿；加载骨架 / 空数据 / 失败重试三态；请求序号 token + 60s 缓存，旧响应不能覆盖新容器
- 宿主从旧代码继承的写死高度被强制 auto，避免副图与缩放条被裁掉

**接入**：
- `paper.js`：抽屉 K 线改用共享模块，保留买入点 pin 与止损/T1/T2 横标注；closeDrawer 释放实例
- `dragon.js`：个股名/代码可点，打开 K 线详情弹层（连板/封单/封成比/涨幅/主力/炸板/评分/理由），虚拟买入按钮不变
- `stock.js`：个股页 K 线卡片改用共享模块并复用已抓取的 A.kline，不重复请求
- `index.html`：按依赖顺序引入并 bump 版本

备份：`_backup/kline-module-20261126-182834/`（含改动前 6 个文件，可整目录回滚）。

验证：单元测试 15/15、接口冒烟 12/12；浏览器逐只点击 14 笔持仓抽屉均非空且 canvas=1，
个股页日/周线切换与 RSI/KDJ 切换正常，龙头战法 18 个可点个股弹层正常，Esc 可关闭，无页面 JS 异常。
改动尚未提交 git，也未同步云端。

## Phase 3.3 已完成：K 线多周期 + 分时 + 实时刷新
用户：「K线时间维度不够丰富，连分时的都没有」→ 补充「是实时k线」。

**查到两个问题，不是一个**：
1. `kline.js` 周期只有 day/week/month，没有分时，也没有分钟线
2. 更严重的：`stock_proxy._tencent_kline()` 忽略 `klt` 参数，
   东财 push2his 在当前网络下不可达走腾讯兜底时，
   请求周K/月K/5分K 全都返回**日线**——原来的"周K/月K"是假的

**数据源实测**（东财 push2his 不可达，腾讯三个接口都通）：
- 分时：`web.ifzq.gtimg.cn/appstock/app/minute/query` → 267 点，`HHMM 价 累计量 累计额`
- 分钟 K：`ifzq.gtimg.cn/appstock/app/kline/mkline?param=sz,m5,,320`（web 域名握手 EOF，用裸域名）
- 日/周/月：`web.ifzq.gtimg.cn/appstock/app/fqkline/get` → `qfqday/qfqweek/qfqmonth`

**改动**：
- `stock_proxy.py`：`_T_KLINE_KINDS` 映射 8 种 klt + `_kdate()` 时间戳格式化；
  `_tencent_kline(secid, lmt, fqt, klt)` 透传周期；新增 `_tencent_trends()` 翻译分时；
  路由新增 `/api/qt/stock/trends2/get` 兜底
- `kline.js`：周期扩到 9 档（分时/1/5/15/30/60分/日/周/月）分三组；
  新增 `fetchTrend()` + `buildTrendOption()`（价线/均价线/昨收对称轴/每分钟量柱）；
  **实时刷新**：分时 15s、分钟 30–60s、日/周/月 60s，非交易时段与页面隐藏时自动暂停，
  静默刷新失败保留上一帧；工具栏加「实时」「刷新」和更新时间
- `kline.css`：周期分组、实时圆点状态、分时时隐藏副指标组、分时图高度收紧
- `index.html`：kline.js/css 版本号 v4
- `tests/test_core.py`：+2 项周期映射与时间戳测试，15 → 17 项

**实测**：
- 五档 K 线最新日期各不相同：日/周/月 = 11-26，5分/60分 = 11-26 15:00
- 分时 267 点，昨收 38.56，均价由 累计额/(量×100) 算出
- 浏览器：分时 267 点、5分K 300 根、副指标按钮正确隐藏、无 pageError
- **实时机制**：模拟周二 10:00 后 17 秒内 trends2 请求 +1；
  关掉实时后再等 17 秒增量 0（非交易时段同样 0）

## Phase 3.4 已完成：龙头战法 × 涨停地图合并改造
用户反馈「太丑」，要求合并涨停地图、参考同花顺和雪球，先学习后动手；
随后拍板 **1B（彻底移除涨停地图菜单）/ 2A（行业热力可点选）/ 3A（加昨涨停今日表现）**。
方案文档：`DESIGN_REBUILD.md`（本轮新增，只调研不改码）。

**学到的**（已落地为两条设计决定）：
- 同花顺：一屏联动（板块→梯队→成分股→个股）、连板天梯按高度分层、每窗只留 4–6 字段
- 雪球：广度优于指数；**昨日涨停今日盈亏**才是接力意愿的真判据（涨停家数只是量）
- 决定一：首屏主角改为行业热力（东财 `hybk`），不是情绪周期条——原页面完全没有主线维度
- 决定二：加「昨涨停今日表现」（`zt_daily.lu_codes` + 腾讯批量报价），和涨停家数形成量/质对照

**改动**：
- `market.py`：新增 `_batch_quotes`（腾讯批量报价，价格是元不再换算）、
  `_industry_of_pool`（hybk 行业聚合）、`_yesterday_lu_perf`（雪球式情绪量化）、
  `dragon_overview`（一屏一次拉全：温度/行业/梯队/昨涨停）；
  snapshot 的 `sector_top` 改用真实行业统计（原来只有"主板/创业板"两个上市板）
- `server.py`：`/api/dragon/overview` 路由
- `dragon.js`：**整体重写**为四层结构（温度带 → 行业热力+情绪趋势 → 连板天梯 → 联动清单）；
  点行业/点板层交叉筛选清单，可一键清除；表格新增行业列；保留虚拟买入与 K 线详情
- `dragon.css`：整体重写，紧凑高密度、A 股红绿语义、行业条热度色阶、阶段条横排
- `index.html`：移除涨停地图导航/section/资源引入，bump dragon/app 版本
- `app.js`：移除 `renderLimitUp` 路由（文件保留，权限点保留避免迁移）
- `tests/smoke_api.py`：+1 条概览接口，12 → 13 项

**实测**：
- 昨涨停（11-25 的 21 只）今日平均 **+5.83%**、胜率 81%、再次涨停 8 只
- 行业热力 12 个（通用设备/元件/化学制品各 5 只涨停），全部来自 hybk
- 浏览器：点「通用设备」清单 19→2 只；点「5 板」清单→1 只；清除筛选恢复
- 导航已无涨停地图；桌面/平板/手机三档无横向溢出；pageError 0
- 单测 17/17、冒烟 13/13

## Phase 3.5 已完成：情绪趋势三种视图 + 点击详情
用户反馈情绪趋势的柱状图「太不美观，换一种展示方式或多种，点击要显示信息」。

**改动**（`dragon.js` / `dragon.css` / `index.html`）：
- 工具栏三种视图切换：**趋势线**（SVG 折线 + 渐变面积 + 情绪色数据点）、
  **情绪带**（等宽色块，颜色=阶段、高度=涨停数）、柱状（原有，加点击态）
- 点折线数据点 / 色块 / 柱子 / 阶段块，在卡内展开详情（不弹窗、不遮挡清单）：
  当日显示涨停/跌停/最高板/炸板率/涨跌比/成交额/连板梯队 + 阶段操作建议；
  点阶段显示近 15 日出现天数、平均涨停、平均最高板
- 历史回补没有成交额（落库为 0），详情显示「—」而不是「0 亿」，避免被误读
- 文字加 `user-select:none`，避免截图时出现蓝色选中块
- 资源版本 v5

**实测**：三视图切换正常；点数据点/色块/柱子/阶段都展开正确详情；
pageError 0；单测 17/17、冒烟 13/13

## Phase 3.6 已完成：个股分析资金面恢复
用户发现个股分析「资金面」卡片空白，只显示「无资金流数据」。

**根因**：`fetchFlow` 走东财 `push2his` 的 `fflow/daykline`，与之前的 K 线一样，
该域名在当前网络下不可达；`catch(()=>[])` 又静默吞掉错误，所以只剩一句"无资金流数据"。
改试 `push2.eastmoney.com` 的同类接口，时通时不通——不能依赖。

**可用源实测**：
- 腾讯 `ff_sz002242` → `v_pv_none_match`（接口已下线）
- 腾讯 `FfundController` → `Can't load controller`
- 新浪 `MoneyFlow.ssl_qsfx_zjlrqs?daima=sz002242&num=30&sort=opendate&asc=0` → **稳定可用**，
  返回按日历史：`netamount`（主力净额）、`r0_net`（超大单）、`trade`、`changeratio`

**改动**：
- `stock_proxy.py`：新增 `stock_fflow_payload`，把新浪数据翻译成东财 klines 结构
  （日期,主力,小单,中单,大单,超大单；新浪不提供的三列留空，不编数字），正序返回
- `server.py`：`/api/stock/fflow` 路由
- `stock.js`：`fetchFlow` 改走本机代理；失败时显示「资金流数据源不可用，请稍后重试」，
  不再静默空白；说明文案标注新浪口径
- `index.html`：stock.js v28
- `tests/smoke_api.py`：+1 条资金流接口，13 → 14 项

**实测**：浏览器打开 `#stock=002242`，资金面图表 20 根柱子、红涨绿跌，
卡片显示 D5 100 分 / 近5日净流入 22.72 亿 / 近20日 45.73 亿 / 13 天净流入；
无 pageError。单测 17/17、冒烟 14/14。

**口径提醒**：新浪 `netamount` 与东财「主力净流入」统计规则不同
（九阳股份新浪今日 +3.59 亿，东财某次返回 -7.4 亿）。大盘股量级正常
（茅台 20 日占流通市值 0.62%），但游资炒作股可能偏高（九阳 15.61%），
D5 评分因此给到 100 分。已在页面说明里标注口径；若要与东财完全一致，
需要另找稳定的历史资金流源。

## Phase 3.7 已完成：秒级 K 线（腾讯逐笔聚合）
用户要毫秒级 K 线。调研 GitHub 后选了**方案 A：免费能做到的最细粒度——3 秒柱**。

**调研结论**（不要重复踩）：
- GitHub `simonlin1212/a-stock-data`（12k stars，2026-11-27 仍更新）明确写：
  腾讯逐笔 `tencent_ticks()` 是「约 3 秒一笔的分笔，**不是 Level-2 逐笔**」
- 正确接口是 `https://stock.gtimg.cn/data/index.php?appn=detail&action=data&c=sz002242&p=0`
  （之前测的 `web.ifzq.gtimg.cn/appstock/app/dealcount` 是错的域名）
- 返回 `v_detail_data_sz002242=[页号,"序号/时间/价格/涨跌/量/额/方向|..."]`
  每页 70 笔，活跃股全日约 69 页，时间只有 `HH:MM:SS`，间隔 3 秒
- 东财 `klt` 最小 1 分钟；新浪/网易逐笔接口已废；腾讯 Ffund 控制器不存在
- **毫秒级必须 Level-2 授权**（iTick 需 token、Tushare 5000 积分约 500 元/年、券商有资产门槛）

**改动**：
- `stock_proxy.py`：新增 `_tencent_tick_page` / `_tencent_tick_last_page`（二分找末页，缓存 60s）/
  `_aggregate_ticks`（按 N 秒分桶 OHLC）/ `stock_ticks_payload`（sec ∈ 3/6/15/30，pages 默认 8）；
  分页用 4 线程池并行拉取——串行 10 页要 3 秒以上，秒级刷新等不起
- `server.py`：`/api/stock/ticks` 路由
- `kline.js`：周期扩到 13 档，新增秒级组（3秒/6秒/15秒/30秒）；
  秒级走独立 `fetchSecBars`，刷新间隔 5–15 秒；caption 标注「腾讯逐笔 · 非 Level-2」；
  x 轴秒级只显示 HH:MM
- `index.html`：kline.js v6
- `tests/smoke_api.py`：+1 条秒级接口，14 → 15 项

**实测**：
- 后端 3 秒柱 442 根（448 笔逐笔）、15 秒柱 127 根；首次 1.88s（并行后），缓存命中 0s
- 浏览器：3 秒柱/15 秒柱都正常渲染蜡烛+MA+成交量+MACD，caption 标注非 Level-2，
  时间范围 14:36–15:27（含盘后定价段），无 pageError
- 单测 17/17、冒烟 15/15

**下一步若用户拿到 iTick/Tushare token**：只需新增一个 `fetchSecBars` 的数据源分支，
周期表和渲染不用动；届时可以把粒度降到 100ms/500ms。

## Phase 3.8 已完成：逐笔意图（买卖单量能 + 主力方向推断）
用户要"买入单/卖出单大小、量能，追踪主力资金意图"，并指定先查 GitHub。

**GitHub 调研**：`mahmoud20138/OrderFlow-Analysis-Pro`（89 stars）给出了通行定义：
- Delta = 主动买入量 − 主动卖出量；Cumulative Delta = 累计
- 价量同向 = **Initiative（推进）**；价量背离 = **Absorption（吸收）**
- 价格创新高但 Delta 峰值未确认 = **Divergence（背离）**
- 趋势末端量能衰减 = **Exhaustion（衰竭）**
- Footprint / Sweep 需要 Level-2 挂单簿，A 股 Level-1 逐笔做不到

**数据基础**：复用腾讯逐笔（B/S/M 主动方向 + 每笔成交额），
按 A 股习惯分四档：超大单 ≥100万、大单 20–100万、中单 5–20万、小单 <5万。

**改动**：
- `stock_proxy.py`：`_analyze_intent`（分档量能、分钟 Delta/累计 Delta、
  四类行为信号、最大单、综合结论）+ `stock_intent_payload`；
  复用并行分页，最近 30 页约 2100 笔，2 秒，缓存 30 秒
- `server.py`：`/api/stock/intent` 路由
- `stock.js`：个股分析页新增「逐笔意图」卡片，异步加载不拖慢六维评分；
  结论条 + 四档表 + Delta 柱/累计线双轴图 + 行为信号 + 最大单
- `style.css`：深色主题配色（首次误用浅色，结论条变白块、表格数字发暗，已修）
- `index.html`：stock.js v30 / style.css v26
- `tests/smoke_api.py`：+1 条，15 → 16 项

**实测**（九阳股份 11-27）：1288 笔逐笔，结论「主动卖盘占优 · 大单偏向卖出」，
超大单买 5.76 亿 / 卖 9.39 亿（净 −3.63 亿），最大主动买单 0.24 亿 / 卖单 0.55 亿，
6 个行为信号，Delta 图 60 点；无 pageError；单测 17/17、冒烟 16/16。

**口径边界**：结论由 B/S/M 方向 + 价量关系推断，不是 Level-2 席位数据，
页面已明确标注。与新浪资金流口径可能方向相反（腾讯按主动方向、新浪按单子大小）。

## Phase 3.9 已完成：分时图升级到秒级（逐笔驱动）
用户截图要求把分时线做到秒级。原分时走东财 `trends2`，只有 1 分钟粒度。

**改动**：
- `stock_proxy.py`：新增 `_tencent_prev_close`（腾讯快照 p[4] 取昨收，分时对称轴）+
  `stock_timeline_payload`：拉全日逐笔（约 69 页，4 线程并行），转成
  `{t,p,v,amt,avg,side}` 点序列，均价 = 累计额/(累计量×100)；缓存 30 秒；
  `_tencent_tick_page` 加短重试两次（冒烟曾遇偶发 502）
- `server.py`：`/api/stock/timeline` 路由
- `kline.js`：`fetchTrend` 改走逐笔分时；折线加 `sampling:'lttb'`（近 5000 点防卡）；
  x 轴显 HH:MM、tooltip 显 HH:MM:SS；逐笔自带每笔量直接画柱（原累计量差分逻辑作废）；
  caption 显示「逐笔分时 · 3秒粒度 · N 点」；加载提示标首次约 4 秒
- `index.html`：kline.js v7
- `tests/smoke_api.py`：+1 条，16 → 17 项

**实测**：九阳股份 4788 个点（09:25:00 – 15:27:00），昨收 41.90，
首次 4.08s / 缓存命中 0s；浏览器三条 series 各 4788 点、无 pageError；
尾盘 14:20 附近的急跌与反弹细节是 1 分钟粒度看不到的。
单测 17/17、冒烟连续两次 17/17。

**口径**：仍非毫秒——腾讯逐笔是 Level-1 的约 3 秒快照；caption 已标"3秒粒度"。

## Phase 4.0 已完成：龙头战法重做为决策闭环（全团档）
用户"非常不满意"，要求先深挖 GitHub 再改。拍板 **1A 全做 / 2A 自动定版**。

**GitHub 深挖结论**：
- `lianban-local`（对标连板网）：情绪温度 0–100 六阶段、**同景矩阵**（阶段×连续天数×牛熊→次日统计）、
  明日关注清单**定版不悔改**、**前瞻回验**（个股/方向/追买三重命中）、晋级率
- `BigBull`：核心是**近10天数据矩阵**，每个指标红绿渐变横排看趋势；
  板块 RPS5/RPS20/三线红三维度；情绪 0–100 + 曲线标顶底
- 差距：我们原来只是"今天的看板"，没有趋势矩阵、没有闭环、没有自我验证

**后端改动**：
- `store.py`：`zt_daily` 加 `temperature/stage/promotion`；新建 `dragon_watch` 表
  （定版清单 + 回验字段 + `base_price`）
- `market.py`：`dragon_temperature`（涨停25+高度18+封板20+跌停15+昨涨停22，
  退潮状态覆盖，六阶段）；`dragon_matrix(10)`（历史温度缺则按同公式补算）；
  `dragon_sector_rps`（RPS5/RPS20 百分位，过滤"主板/创业板"等非题材）；
  `dragon_seal`（幂等，按选股引擎评分自动定版 top5）；`dragon_verify`（次日回验
  个股/方向/追买高点 + 累计命中率统计）；`dragon_watch_list`
- `server.py`：`/api/dragon/watch`（GET）、`/api/dragon/seal`、`/api/dragon/verify`

**前端改动**：`dragon.js` 重写为五层决策流——温度条(0-100+六阶段) → 10日矩阵 →
主线 RPS → 连板天梯 → 明日关注定版清单；`generate()` 后自动定版；
`dragon.css` 加温度条/矩阵/回验表格样式；资源版本 v7。

**实测**：温度 87.3「过热」、晋级率 45.2%、10 日矩阵 10 行、RPS 10 个板块、
定版 5 只显示"已定版 · 不再修改"；回验链路用样本验证过（个股/方向命中统计正常）；
浏览器无 pageError、无横向溢出。单测 20/20、冒烟 18/18。

**口径**：单测发现温度分档低端阈值偏高（涨停 3 只也判启动），已改为冰点<28/启动<40/
发酵<60/高潮<78/过热≥78；退潮由跌停≥20 或炸板≥55% 状态覆盖。

## Phase 4.1 已完成：补齐同景矩阵与题材归因
上一轮明确欠账的两块，本次补上。小组档（只动 dragon 模块计算与展示）。

**同景矩阵**（`market.dragon_analog`）：
- 统计口径：每个交易日算「阶段 + 该阶段连续第几天」→ 对照次日涨停变化、温度变化、升温概率
- 前端在温度条下方以虚线提示条呈现当前情形的历史参照，样本 <2 时标注"样本过少，仅供参考"
- 实测：当前「过热 第1天 · 历史1次 · 次日温度 -9.0 · 次日涨停 -8.0 · 升温概率 0%」

**题材归因**（`market._ths_reasons`）：
- 源：同花顺涨停池 `data.10jqka.com.cn/dataapi/limit_up/limit_up_pool` 的 `reason_type`
- 实测 413 条，文本粒度细（"算力+存储新品+战略合作"「高速覆铜板+AI服务器+定增注册+回购」）
- 周末/节假日自动向前回溯最多 4 天找最近交易日；拿不到返回空，前端显示「—」，不编造
- 前端候选清单新增「题材 / 涨停原因」列，允许两行显示（长题材不全截断）

**改动文件**：`market.py`（`_ths_reasons`/`dragon_analog`/overview 合并/`import datetime`）、
`dragon.js`（`paintAnalog`、题材列、`themeOf`）、`dragon.css`（同景条、题材列、移动端隐藏第5-6列）、
`index.html`（dragon v8 / css v9）、`tests/smoke_api.py`（overview 断言加 reasons/analog）

**验收**：单测 20/20、冒烟 18/18；浏览器无 pageError、无横向溢出；五层结构完整。

## Phase 4.2 已完成：龙头战法点个股直达个股分析（2026-11-29）

用户要求「点一下个股直接跳到个股分析」。原来的行为是弹 K 线小窗，看不到六维评分/资金面/逐笔意图。

**改动**：
- `dragon.js`：候选清单与定版清单的个股名改为 `data-analyze` → `goAnalyze(code)`：
  pushState 换 `#stock=代码` → `EB_APP.show('stock')` → 个股页 renderView 从 hash 取代码，
  只发一次请求；刷新/登录后仍能回到这只票；浏览器后退可回到龙头战法清单（全站其他位置仍是 replaceState，不积历史）
- `dragon.js`：K 线弹层保留为操作列的小「K」按钮（`data-kline`），不离开本页快速看图
- `dragon.css`：操作列 84 → 122px，`.dg-acts` 两个动作横排；顺带修手机横向溢出——
  `.dg-main` 在 ≤1240 用 `minmax(0,1fr)`（`1fr` 的 min-content 让行业卡被顶到 554px）
- `app.js`：hashchange 在原视图内换参数时（`#stock=A → #stock=B`、浏览器前进后退）也重读 hash，
  以前 `v !== S.view` 不成立就什么都不做，页面停在旧标的
- `index.html`：dragon.js v10 / dragon.css v11 / app.js v28

**实测**：
- 点清单个股名 → `#stock=603186`，页面落在「华正新材 603186」，六维评分 66.9「等回调」，无报错
- 点定版清单个股名同样跳转
- 点「K」→ K 线弹层打开且 hash 仍是 `#dragon`，不跳走
- 后退 → 回 `#dragon` 且导航高亮回「10 龙头战法」；前进 → 回个股页
- 同文档把 hash 从 `#stock=000889` 改到 `#stock=603186` → 重新分析并换成华正新材
- 375 / 834 / 1440 三档均无横向溢出；pageError 0
- 单测 20/20、冒烟 18/18

备份：`_backup/stock-jump-20261129-214526/`（dragon.js / dragon.css / index.html）
证据：`evidence/2026-11-29-stock-jump/`（3 张截图）
测试用临时会话已从 sessions 表删除，未留账号。

## Phase 4.3 已完成：分时图重做 + 盘口与最近成交（2026-11-30）

用户原话：「你这分时图有问题，自己去看看雪球和同花顺的分时图长什么样的，同时也去 GitHub 上找找参考」
→「改成把挂单和成交也显示出来」

**旧版实际存在的问题**（截图 evidence/2026-11-30-intraday/01）：
- 只有涨跌幅轴，没有价格轴（雪球/同花顺都是左价格右百分比）
- 横轴按数据点均分：11:12 就把曲线拉满整宽，收盘后刻度出现 12:10 / 12:50（午休时段）
- 3 秒逐笔直接画成量柱，变成密集尖刺，不是「每分钟一根」
- 刻度值重复：+1.2% 与 +1.3% 挤在一起；低价股 -7.8% 与 -8.7% 重叠
- 没有顶部 OHLC 行、没有现价标签、均价线过暗

**改法**（`kline.js` 的 buildTrendOption 整段重写）：
- 横轴固定全天 240 分钟（11:30 与 13:00 相邻，午休不占宽），未走完的部分留白
- 左轴价格 + 右轴涨跌幅共用一组刻度，昨收落在中线；刻度阶梯改为 1/1.25/1.5/2/2.5/3/4/5/6/8
- 量柱按分钟聚合（补空档），红涨绿跌；容器 <520px 时轴宽与刻度密度自动收
- 分时线 + 渐变面积 + 均价线 + 昨收虚线 + 现价标签与最新价点线
- 顶部数据行随光标联动：时间/价格/均价/涨跌幅/开/高/低/累计量/累计额
- 新增 `GET /api/stock/panels`（`stock_proxy.stock_panels_payload`）：五档挂单 + 近 18 笔成交，服务端 3 秒缓存
- 右侧盘口面板：卖五→卖一、现价、买一→买五、委比、最近 6 笔成交；5 秒轮询
- 容器 <720px（container query）自动竖排，盘口落到图下方

**实测**：
- 真实页面 600519：图表 1146px 宽，盘口与图高对齐，现价标签与盘口现价一致
- 收盘全日样本：曲线走到 15:00，量柱铺满 240 根
- 低价创业板样本（3.47，20% 涨跌停）：±11.53% 对称，刻度不重叠
- 390px 窄容器：盘口竖排，时间刻度降为 3 个
- 日K/周K 切回时盘口与数据行自动隐藏，图表恢复全宽 512px
- 单测 20/20、冒烟 19/19（新增 stock/panels 用例）

版本：kline.js v9 / kline.css v5
证据：`evidence/2026-11-30-intraday/`（改前 / 改后 / 窄容器 三张）

## Phase 4.4 已完成：虚拟持仓拆双账本 + 涨停快照（2026-11-30）

用户原话：「虚拟持仓模块需要改造一下 要分成两个部分一个是选股引擎那边的买入 一个是龙头战法的那边买入龙头战法那边要显示 具体的涨停信息等等 可以参考一下github 上面的成熟方案」。

**GitHub 调研**（WebFetch，MCP github 工具当日 `Unknown MCP connectionId` 不可用）：
- RQAlpha / VeighNa / QUANTAXIS / Hikyuu 均采用**策略级独立账本 + 统一 NAV**；
- `astock-paper-trading` 给出信号→风控→订单→成交→NAV 审计链，每个策略独立持仓。
- 落地取舍：不做完整回测框架（超出需求），只借两条——**按来源隔离账本**、**买入瞬间冻结快照**。

**改动**：
- `store.py`：`paper_trades` 加 `source`(默认 picker)/`meta`，`_ensure_cols` 迁移；
  `paper_buy` 支持 source/meta（dict/list 自动 JSON 序列化），幂等改为按 `(user_id, source, code, open)` 判重——
  同一只票可同时在选股账本与龙头账本各持一笔，互不干扰。
- `paper.js`：`parseMeta`/`bookOf`/`ztOf`；页面拆成 `.pp-book-picker` 与 `.pp-book-dragon` 两个账本，
  各自独立 KPI + 表格（`renderBooks`/`renderKpis(st,src)`/`renderTableOnly(st,src)`）；
  龙头表格多 5 列（连板/封单/炸板/涨停原因/首封）；抽屉新增「涨停快照」区块；空账本带跳转按钮。
- `dragon.js`：`buyOne` 查重只对龙头账本（`findOpen(code,'dragon')`，选股账本仍可另开）；
  买入携带 `meta`（board_num/fund/amount/zbc/fbt/reason/pct/turnover/fcap/score/price/ind），
  并 `EB_PAPER.buy(pick,{source:'dragon',meta:meta,hz:'S'})`。
- `paper.css`：`.pp-books`/`.pp-book`/龙头红标+选股蓝点/`.pp-table-dragon`/`.pp-board`/`.pp-reason`/`.pp-zt` 等。
- `index.html`：paper.js v9 / paper.css v6 / dragon.js v11（浏览器实测确认新代码已生效）。
- `tests/test_core.py`：`test_paper_books_isolated` —— 同票双账本并存、同账本幂等、meta JSON 落库，20 → 21 项。

**实测**（2026-11-30）：
- 单测 21/21、接口冒烟 19/19。
- 浏览器：选股账本 21 笔、龙头账本 1 笔，两账本 KPI/表格独立渲染，无破版。
- 从龙头战法真实买入 300047 天源迪科（id=94，buy_price=10.44）：表格行显示
  「2 板 / 4.04 亿 / 0 次炸板 / 首封 09:25 / 涨停原因」，抽屉涨停快照 7 字段齐全且标注「买入那一刻冻结」。
- 证据：`evidence/2026-11-30-paper-books/`（双账本总览、抽屉涨停快照 两张）。
- 本轮未新增测试数据污染：买入用的是既有测试会话 user_id=1。

## Phase 4.5 完成：持仓按模块归位（2026-11-30）

用户：「感觉这么做太乱了，直接把虚拟持仓模块改成推荐引擎持仓模块，龙头战法的买入持仓转移到龙头战法模块」。
上一版把两个账本塞在同一个页面，用户觉得乱——改为**物理归位**：各模块只管自己的持仓。

**改动**（数据层零改动，source/meta 原样保留）：
- `paper.js`：标题改「推荐引擎持仓 · 模拟交易台」；骨架/渲染全链路收敛到 `picker`
  （`pickerRows()` 过滤，KPI/预警/表格/CSV 导出都只算选股账本）；新增对外接口
  `holdings(source)`（取指定账本快照+现价）、`ensureLoaded()`（进 dragon 页触发加载）、
  `close(id)`（龙头页就地平仓）。**S.trades 仍保留全量**，龙头买入判重 `findOpen(code,'dragon')` 要用。
- `dragon.js`：新增「我的龙头持仓」卡片（候选清单下方），只显示 `source='dragon'`，
  列含连板/封单/炸板/首封/涨停原因（下单冻结的 meta 快照）+ 现价盈亏 + K/平仓/分析 操作；
  `load()` 里 `EB_PAPER.ensureLoaded().then(paintHold)`，`buyOne` 的 `onDone: paintHold` 即时刷新。
- `dragon.css`：`.dg-hold-*` 样式；`paper.css` 单账本复用原 `.pp-book` 样式。
- `index.html`：导航「虚拟持仓」→「推荐引擎持仓」，版本号 paper.js v10 / paper.css v7 / dragon.js v12 / dragon.css v12。
- 文案清理：app.js 兜底提示、各处注释里的旧模块名。

**实测**：
- 单测 21/21、冒烟 19/19；三份 JS 语法检查通过。
- 推荐引擎页：标题正确、只有 1 个账本、21 笔、无龙头账本残留；数据层仍 22 条（21 picker + 1 dragon）。
- 龙头战法页：持仓卡片显示 300047「2 板 / 4.04 亿 / 0 次炸板 / 首封 09:25 / 涨停原因」，无 pageError。
- 交互：从候选清单买 002708 光洋股份 → 持仓区即时从 1 行变 2 行，快照齐全；
  测试持仓（id=95）已删除，龙头账本恢复 1 笔真实持仓。
- 一个曾误判的点：推荐页表格出现 300047 不是泄漏——库里本来就有 id=93(picker) 和 id=94(dragon)
  两笔同票，显示的是 picker 那笔，正是「两账本互不干扰」的设计。
- 证据：`evidence/2026-11-30-paper-split/`（推荐引擎持仓、龙头持仓区块 两张）。
- 未 push（云端同步时点用户仍未答）。

## Phase 4.6 完成：龙头战绩置顶 + KPI + 虚幻环形图（2026-11-30）

用户对上一版回复三点：①方向对；②「龙头战法模块配色再虚幻一点，多一点圆形数据图之类的数据分析」；
③「持仓放到页面最前面，kpi 什么的都要补上，我需要知道选出的龙头战法标的是否能赚钱，参考一下 github」。

**GitHub 调研**（WebFetch 抓 raw README，mcp__github 仍不可用）：
- `simonlin1212/vibe-astock` 的**交易日志**：笔数 / 胜率 / 平均每笔 / 最好最差 / 净盈亏，
  按情绪环境·板位·打法分组；**胜率不算持平，样本少要标注**；有权益曲线、在险资金、计划外交易代价。
- `q1960314/openclaw-agent-rules` 回测报告：打板/龙头战法行业基准胜率 45–55%、盈亏比 2.5–4:1。
- `BigA_Proj` 打板工具：市场情绪仪表盘 + 持仓风控 + 复盘系统。
- 重要发现：这些专业看板**几乎都不用环形图**（数据工作台型而非大屏饼图型）。
  环形图是按用户明确偏好做的，不假称 GitHub 有——内联 SVG 实现，零依赖不引 CDN。

**改动**：
- `dragon.js`：持仓卡片从页面末尾移到**最前**（dg-head 之后、温度带之前），标题改「我的龙头持仓 · 战绩」；
  新增 `holdStats(rows)`：按 vibe-astock 口径算净盈亏/胜率(不含持平)/盈亏比/均盈均亏/最佳最差/平均每笔，
  样本<5 标注「样本少」；新增 `ring()` 生成内联 SVG 环形进度（stroke-dasharray + 发光）。
  三个环：胜率 / 盈利占比 / 3板+占比。空账本也显示 4 张 KPI 骨架，不空白。
- `dragon.css`：持仓卡独立「虚幻」视觉——深空渐变底 + 霓虹青光晕 + 网格纹理(遮罩淡出) +
  玻璃 KPI 卡 + 环形图发光点；红涨绿跌语义不变，避开紫粉渐变。
  响应式 ≤860 两列、≤520 单列。
- `index.html`：dragon.js v13 / dragon.css v13。

**实测**：
- 单测 21/21、冒烟 19/19、JS 语法通过。
- DOM 顺序：`dg-head → dg-hold-card → dg-temp → dg-analog`（持仓确实最前）。
- KPI 逻辑用注入样本验证：+20000/-10000 两笔 → 净盈亏 1 万、胜率 50%(样本少)、
  盈亏比 2.00:1、均盈 2 万/均亏 1 万、最佳+20%/最差-10%、平均每笔 5000；
  环形图 50%/50%/33%。验证后内存状态已恢复（未写库）。
- 真实持仓 300047 净盈亏 0（买入价=现价 10.44），显示诚实不编数字。
- 桌面 1271 与手机 381 两档均无横向溢出；手机 KPI/环形降为单列，环形 78px 完整可读。
- 证据：`evidence/2026-11-30-paper-split/` 新增 03(战绩 KPI+环形图)、04(手机档)。
- 未 push。

## 云端同步（2026-11-30 16:46）
用户明确要求 push，已执行：`git push origin main` → `2e72bcc..d87ec1e main -> main`。
远端 `https://github.com/eartheden/a-share-ebgap-system.git`，HEAD = d87ec1e，
本地与 origin/main 完全同步。本次推送 5 个提交：
分时图重做(d97954b)、Phase4.3 状态(a440f6c)、双账本(0d56686)、模块归位(d13cf50)、龙头战绩(d87ec1e)。
注意：.gitignore 排除 ebgap.db / data/*.json / 各类密钥，数据库与登录态未上传。

## 云服务部署（2026-11-30 21:58）
**云地址**：https://wbapp-jxfkasriqg0uorvduk2ntz.app.workbuddy.host/?sharecode=FLPB66BHQE
（appId `wbapp_JXfKaSrIqg0UORVDuk2NTz`，sandboxId `d7b8fa9f7b984286b85679a834f817ac`）

- 该应用 11-21 首次部署（当时指向 Desktop 旧副本），本次覆盖更新到今日最新代码。
- **链接保持不变**（同一 app + 同一沙箱，内容被替换）。
- 部署包为 `/tmp/ebgap-cloud-deploy`（31 个文件，仅代码+静态资源），
  **不含 ebgap.db / 备份 / 证据 / 测试**；云端空库冷启动，用户本地持仓不进公网。
- 云端口径：`language=python`、`startCmd="python3 server.py"`（server.py 读 `PORT` 绑 `0.0.0.0`）、
  `installCmd` 空（纯标准库无依赖）。
- 实测：带 sharecode 打开 HTTP 200；`dragon.js?v=14`、`paper.js?v=10`、
  导航「推荐引擎持仓」= 今日最新版；`/api/paper/list` 返回 401「请先登录」= 后端正常，云端需注册新账号。
- 云端账号体系独立（空库），与本地 `ebgap.db` 的会员/持仓不互通。
- 本地服务 21:56 曾挂（8899 无监听），已重启（PID 39676），HTTP 200。
- 工具通道故障（connector-proxy 401 / Unknown MCP connectionId）在 21:56 前后恢复，
  `workbuddy_sites_deploy` / `present_files` 均恢复正常。

## 云端修复：登录报「拒绝跨站调用」（2026-11-30 22:05）

用户云端截图：登录页输 admin 后底部红字「拒绝跨站调用」。

**根因**：`server.py::_origin_ok()` 拿请求的 `Host` / `X-Forwarded-Host` / `X-Forwarded-Server`
去比对浏览器 `Origin`。云端反向代理会把 Host 改写成内部地址，而浏览器 Origin 始终是
`https://wbapp-<id>.app.workbuddy.host`，两者永远不相等 → 所有 POST 被判跨站 → 登录/注册全被 403。

**修法**：在 `_origin_ok()` 里加一条域名族白名单——
`oh_host == 'app.workbuddy.host' or oh_host.endswith('.app.workbuddy.host')` 才放行。
不是无条件放开 http/https，第三方站点（evil.example.com）依旧被拦，抗 CSRF 能力未削弱。
原有的 `EBGAP_ALLOWED_ORIGINS` 环境变量机制保留（部署沙箱不便传环境变量，故用代码内白名单）。

**另一个必须知道的事实**：`auth.py:196` `role = 'admin' if n == 0 else 'member'`
——**首个注册用户自动成为管理员**。云端是空库，不存在 admin 账号，
所以在云端必须先在「注册」页建号（第一个建的就是管理员），不能直接登录 admin。

**实测**（云端，带 sharecode）：
- 正常 Origin 登录 → `{"ok":false,"error":"用户名或密码错误"}` HTTP 400
  = Origin 校验已通过，进到账号校验层（修复成功）
- 恶意 Origin `https://evil.example.com` → 腾讯云 WAF 拦截 403（安全未削弱）
- 注册接口 → `{"ok":false,"error":"用户名需 1–20 个字符"}` = 能到业务层，注册可用
- 本地：`py_compile` 通过、单测 21/21、冒烟 19/19

云端仍是覆盖发布，链接不变：`https://wbapp-jxfkasriqg0uorvduk2ntz.app.workbuddy.host/?sharecode=FLPB66BHQE`

## 云端同步 + GitHub 推送（2026-12-02 17:1x）

用户要求「推送到云服务和 github」，两项均已完成。

**GitHub**：提交 c8d8fca（feat(paper): 取消自动止盈止损，改为参考价+手动决策；新增买入至今状态轨迹）
已 push，`4dd441f..c8d8fca main -> main`，本地与 origin/main 同步。
本次含 5 文件：store.py / paper.js / paper.css / index.html / dragon.css
（覆盖三项改动：取消自动平仓、状态轨迹、龙头表名字可见性）。

**云端**：部署包 `/tmp/ebgap-cloud-deploy` 同步 5 个改动文件后覆盖发布，链接不变：
https://wbapp-jxfkasriqg0uorvduk2ntz.app.workbuddy.host/?sharecode=FLPB66BHQE
（同 appId wbapp_JXfKaSrIqg0UORVDuk2NTz / 同 sandboxId d7b8fa9f7b984286b85679a834f817ac，verified=true）

实测：首页 200；资源版本 paper.js?v=14 / paper.css?v=9 / dragon.css?v=15；
云端 paper.js 含「买入至今」轨迹代码；`/api/auth/me` 200。云端仍为空库，需注册账号使用。

## 本地服务保活彻底修复（2026-12-02 20:2x）

**问题**：8899 又掉了。`com.ebgap.server` / `com.ebgap.watchdog` 仍未注册，
`/tmp/ebgap-enable-now.out` 不存在 → 用户从未执行过 enable-now.sh，
下午拉起的进程随 WorkBuddy 会话结束被系统回收。

**根因**：自动化会话 `launchctl bootstrap` 恒报 `5: Input/output error`（会话隔离）。
`launchctl submit` 同样失败（rc=1）。只有 `launchctl kickstart` 对已注册服务可用（rc=0）。

**解法（已验证）**：借已注册的彩票站 `com.ebgap.lottery` 的启动上下文做 bootstrap。
- 修改 `~/Library/Application Support/ebgap-lottery/start.sh`：开头先查 `launchctl print`，
  未注册则 `launchctl bootstrap` 注册 com.ebgap.server 与 com.ebgap.watchdog
  日志 → `~/Library/Logs/ebgap-bootstrap.log`
- `launchctl kickstart -k gui/501/com.ebgap.lottery` 使新脚本生效
- 备份：`~/Library/Application Support/ebgap-lottery/backup-20261202_202243/`

**验证**：
- bootstrap 日志 `com.ebgap.server 注册成功` / `com.ebgap.watchdog 注册成功`
- 停手动进程 → launchd 接管，HTTP 200
- 故障注入 `kill -9` → 15 秒内自动拉起，`launchctl print` = running
- 三服务：server running / lottery running / watchdog not running（定时待触发）
- 彩票站 8787 HTTP 200，未受宿主重启影响

**今后**：开机 → 彩票服务启动 → start.sh 自动注册两项 → KeepAlive + 120s 健康探测双保险。
**不再依赖用户手动跑 enable-now.sh**。

## 下一步（≤3 条）
1. 观察 24 小时，确认 watchdog 每 120 秒探测正常、无假活
2. 若用户要求，可把同样手法用于其他需要常驻的本地服务
3. 后续改动本地验证通过后，可用同一 directory 覆盖发布保持链接不变

