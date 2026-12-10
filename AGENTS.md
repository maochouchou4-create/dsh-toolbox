DSH 插件包。README 只留插件页展示的短卡（宿主把已装包 README 全文渲染进插件页）；本文件＝开发文档＋施工纪律：能力边界、契约、通道机制、结构都在这里。

## 开工前

- **改动落点地图（先看这条再找文件）**：本包终态＝一件注入件（`lib/memory/` 记忆索引）；离线工具两件在
  `scripts/`（体检、记忆读取闲置清单），都不参与运行期。
  **数据文件现读不缓存——改完下次请求即生效；代码（`lib/*.js`）随新会话加载，运行中会话保持旧代**。
- **插件改动：新会话即新代，宿主不必重启**。宿主（web 形态）对插件 `lib/*.js` 逐会话导入：
  宿主进程不重启，新起会话（含 subagent）即加载盘上当前代码；运行中会话保持旧代到它结束。
  本会话不重启宿主（重启会掐断会话）；交付时报实际验到的，运行中会话的旧代行为不归本批背书。
  例外＝**装卸/替换已装包不换模块代**：`plugin_manager install_bundle D:\code\repos\dsh-toolbox`
  之后必须重启 dsh web 才激活。
- **先装依赖**：`npm test` 与清单脚本用到 `exceljs`（`devDependencies`，锁文件入库）。新克隆、或
  `pnpm-lock.yaml` 变了之后在仓根跑 `pnpm install`；没装时读清单那条测试一加载就报找不到包，
  清单命令自报缺依赖。注入件本身运行期零依赖。

## memory 机制（写侧契约同改面＝插件三码件＋agent-data 的 memory-writing 技能（细则）与 AGENTS.md 记忆书写节（指针），此处只记它们不载的）

- profile 接线（`~/.dsh/profiles/web/cordis.patch.yml` 的 `- id: dsh-toolbox` 行）：
  只配 `memoryRoot: <agent-data 仓绝对路径>`（store＝memoryRoot/memory；每台机都须显式配置）。
  本机段目录名＝主机名归一化（小写、点号前主名、非 `[a-z0-9-]` 折中划线；`lib/memory/host.js`），
  不进配置——换机器、换 profile 都不必重配，没有「未配置」这一档。
- 四重预算在 `lib/memory/core.js` 声明（段内索引行数/字符、单条派生行、注入块整块）；数值别照抄
  文档——`check:memory` 末尾自报当前定档与实测。整块超线**运行期不截**（截整块会整批静默丢
  索引行，丢了比超预算难查），只判红归离线自检。段真被截时块尾多一行
  「本次注入有 N 段索引超预算已截断」；一段没截那行不出现。
- `composeMemory` 每回合现读现算、不留任何跨回合结果：条目原地手改（改正文/触发词）下回合
  即见；实测成本对照模型调用无感（具体数字归 git 历史）。读侧诊断（frontmatter 不合规、重名
  那几条）每趟如实上报，日志去重由外层 warnOnce 兜。
- 共享段跨机 git 合流：两台各自干净、合流后仍可能 title 撞名——合流后跑一次 `check:memory` 兜；
  修法＝改撞名条目的 frontmatter title 键（title 与文件名本就是两回事），不是删条目。
- 写侧围栏：memory 写改删走宿主 write/edit/rm，受会话文件策略围栏——记忆根在工作区之外时写记忆
  才要求 `danger-full-access`；两机记忆根都指 agent-data 仓、落在常用工作区内，常规会话不受围栏
  影响。批次的记账落在记忆条目，插件没有第二份过程数据档。

## 记忆读取闲置清单（离线脚本，不参与运行期）

- 为什么有它：条目只增不减时，「哪条很久没人打开过」是清理冗余唯一可用的线索。它不在条目文件里
  （文件时间只记改动，访问时间被注入侧每回合的头读刷平），在本机 DSH 会话日志里——Agent 每次 `read`
  打开文件，宿主都落一条事件。脚本每次运行时从日志现算，**不另存读取记录**：会话日志是这份事实的
  唯一所有者，再存一份就要再养一套跨机同步与过期。
- 命令：`node D:\code\repos\dsh-toolbox\scripts\memory-read-idle.mjs <记忆根> [--sessions 会话日志目录] [--out 输出目录]`。
  记忆根实参与体检同形，只收一个位置实参（本机段取本机主机名）；日志目录缺省跟启动器同一口径
  （`--sessions` → 非空白 `$DSH_HOME`，开头的 `~` 会展开 → `~/.dsh`，再接 `sessions`）。清单落
  `<记忆根>/实施方案/记忆读取闲置清单-<日期>.xlsx`：列宽按内容写进文件、天数与次数是数值、首行冻结，
  打开即是成品——选 .xlsx 是因为 CSV 写不进列宽，表格软件只能猜，日期列窄一格就显示成一串 `#`。
  **全表只进文件**，对话里只印摘要（范围、分布、最久没读的前 10 条、文件路径）。表已按闲置天数排好，
  筛选在表格软件里做（带筛选的运行会把当天全表覆盖成筛选版，所以脚本不设筛选参数）。
- 口径三条：①读＝`read` 工具调用，直接调与 run_code 内调都算，grep 带出的行不算；②条目匹配按 store
  内相对路径——日志里的读取路径有旧仓根、并行工作树副本、相对路径（按会话头里的工作目录拼）等多种
  写法，按完整路径会漏；③闲置天数＝现在 −
  max(最后读取, 最后改动)，最后改动取文件时间（重新克隆或跨盘搬仓后会统一变成搬仓当天，那几天清单
  偏空，方向安全）。范围＝共享段＋本机段，对机的读取看不到。
- 出错方式：日志头版本比脚本认得的新、有日志但认得出的会话 0 份、日志目录不在、记忆根下扫到 0 条、
  参数给错——都以非 0 退出且不出清单。跳过并在摘要里报数点名的三类：单个日志读不了（多半正在写）、
  旧格式日志（升级 DSH 前留下的）、首行不是会话头。DSH 升级后若日志格式变了，先改脚本再信清单。
  要 Node ≥ 22.15（内置 zstd 解压）；它或 exceljs 缺了，命令自己报一句人话。

## 结构（深模块口径）

```text
lib/index.js            胶水：装配 memory 注入件＋try/catch 隔离；configShape 直通
lib/value.js            值判据原语（isNonBlankString）
lib/warn-once.js        告警去重工厂（makeWarnOnce：注入告警「同消息只报一次」）
lib/fs-guard.js         错误码词表与族标识（codedFsError，零 node:fs）
lib/memory-root.js      记忆根默认值/归一（含 ~ 展开，expandHomePath 两个离线脚本共用）、实参双形归一、store 落点、错误文案归一（零 node:fs）
lib/memory/             记忆注入＋自检：index.js 装配；host/core/frontmatter/patterns/naming/assemble/segments 纯模块
test/ scripts/          node:test 单测；checks.mjs 检查项数组＋check-memory-index.mjs 薄壳
                        read-idle.mjs 记忆读取闲置清单的采集与渲染（xlsx 经 exceljs 写出）＋memory-read-idle.mjs 薄壳
pnpm-workspace.yaml     本仓唯一的项目级 pnpm 设置：不自动装 peer（peer 由宿主运行期提供）；写在 .npmrc 里实测不生效
```

模块接口只有两件：`register(ctx, config)` 与 `configShape`。注入起不来只降级记忆块并留全栈日志
（胶水 try/catch），不把整包拖进 DOA。纯函数文件零宿主依赖、可直接单测；含宿主 import 的装配文件由
`test/imports.test.js` 静态解析钉住接线（防搬家断链、防 inject 漏声明）；各文件为什么落在这层，理由在文件头注释。

## 改 memory 契约时

契约散在多处，**改一处必须同改其余处**：注入装配面 `lib/memory/assemble.js`（注入块装配）与
`lib/memory/index.js`（注册与描述词）、判定与派生 `lib/memory/naming.js`（条目名与保留名判定）与
`lib/memory/frontmatter.js`（frontmatter 契约与索引行派生）、跨仓的书写规范
agent-data 的 `.agents/skills/memory-writing` 技能（写法细则的唯一家；AGENTS.md「记忆书写」节只留加载指针，
细则不随索引注入）。规范与实现不同步＝条目按旧格式写进来、`check:memory` 判红或漏判；改判定
常量（单文件红线等）时同步 `scripts/checks.mjs` 的 guard 文案与镜像测试，数字不在
两处各抄一份。

## 完成标准

一次交付在这两条都绿才算完（都是一条命令，秒级）：

```text
npm test            # exit 0（删用例须在提交说明里逐条申报）
node D:\code\repos\dsh-toolbox\scripts\check-memory-index.mjs <记忆根> [机器id]   # 记忆索引预算、frontmatter 契约与段内 title 重名（改记忆侧才跑）
```

`npm test` 三类面：零宿主依赖层直测（纯函数＋node 适配器真 I/O，跑临时目录）、注入/装配层的
宿主替身、接线静态解析。`check:memory` 判绿＝**exit 0 且输出末尾有自报名单**：它自己以顶层脚本形态
运行，检查项数组在 `scripts/checks.mjs`，薄壳 `scripts/check-memory-index.mjs` 没有
「被直接运行才执行」那道守卫，所以「静默没跑」和「跑绿了」只能靠这两样区分。

- 测试**删减须显式申报**：前提失效优先改写（旧断言换新断言，行为变化可见）；真要删
  在汇报里单独说明为什么——防施工者为过门静默拆守卫。
- `check:memory` 的第二个实参是**机器 id**（与主机名归一化的产物同形同值域），它决定
  哪一段算「本机段」：不传就取本机主机名，只在要检别的机器时才传。`machines/<id>/` 不存在
  以 1 退出（老机器先做条目迁移，新机器先接入）。
  覆盖项与定档数值都以脚本自报为准（跑上面那条命令，末尾逐项打印 id／判据／守的常量）——本文件不手抄清单，脚本一改就会与手抄的那份分家。
- **超线先收敛**：新增或改写记忆条目后若整块超定档，先并／删条目、收紧条目 description
  （索引行由它派生）；不自动抬线。确需抬线必须在 commit message 里写明新实测值与理由，且新余量按
  「还能装几条新条目」换算（用实测的条目派生行均长），不按百分比——百分比定的线在语料
  一变就名不副实，实测按百分比定的线连一条新条目都装不下，等于每次写记忆都要抬线。
- `npm test` 覆盖不到运行期（宿主接线、注入块在真实会话里的样子），所以它是下限
  不是上限：改动触及注入或工具契约时，附上你实际验到了什么、没验到什么。
- 改 `scripts/read-idle.mjs` 的采集侧后真跑一次清单命令、把摘要贴进回报：单测的日志是几十行的现造
  夹具，吃不到真日志的体量与并发扫描。

## 硬边界

- `lib/memory/` 下除装配层（`index.js`）外一律零宿主依赖，可直接单测。新增文件按这条规则就位，不要维护枚举清单。
  `test/imports.test.js` 静态解析钉住导入面与 node:fs 直连的定性表，搬家断链、
  新模块漏定性都会红。
- 版本号随契约走：配置键面、工具参数面、注入块结构、frontmatter 契约任一变更都算破坏性变更，
  minor 位就是破坏位（1.8.0 → 1.9.0），并与本文件的对应描述同批改。
- 版本号不靠记性：市场判「有没有新东西可装」只读仓库 `package.json` 的 `version`（与已装版本比），
  版本不动就只显示「有新提交（未发版）」。`.githooks/pre-commit` 于是把「动了 `lib/**` 而版本与 HEAD
  相同」的提交自动 patch 升一位并进同一次提交（壳 `scripts/bump-version.mjs`／判定 `scripts/version.mjs`／
  单测 `test/bump-version.test.js`）；破坏性改动依上一条先 `npm run bump -- minor` 再提交，钩子见版本已变
  就不碰。**新克隆一次性启用：`git config core.hooksPath .githooks`**——没启用就是不跑，等于回到靠记性。
