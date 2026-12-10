/**
 * dsh-memory 读侧单测（node:test，零宿主依赖）：记忆根路由、条目名判据、注入块组装、索引预算。
 * 只钉对外契约：注入块长什么样、坏条目怎么处置、预算怎么截、什么输入当场抛。
 * 夹具在临时目录搭建，测后清理；每个用例独占一个根目录。
 */
import { before, test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, isAbsolute, join, resolve } from 'node:path'
import { INDEX_CHAR_BUDGET, INDEX_LINE_BUDGET, applyIndexBudget } from '../lib/memory/core.js'
import { DEFAULT_MEMORY_ROOT, expandHomePath, memoryRootFromArg, resolveRoot } from '../lib/memory-root.js'
import { HEAD_CHUNK_BYTES, composeMemory } from '../lib/memory/assemble.js'
import { isEntryName } from '../lib/memory/naming.js'
import { entry, memoryTree, tempRoot } from './helpers.js'

let base

before((t) => {
	base = tempRoot(t, 'memory-core')
})

/** 独立根目录：建 store 顶层（共享段）与 machines/home/（本机段）；返回根与两个目录。 */
const fixture = (name) => memoryTree(base, name, 'home')

test('resolveRoot：缺省兜底与绝对化一步做完，对已绝对化的入参幂等（注册期归一过再传进来不变形）', () => {
	assert.deepEqual(resolveRoot(DEFAULT_MEMORY_ROOT), { root: join(homedir(), '.dsh', 'memory'), store: join(homedir(), '.dsh', 'memory', 'memory') }, '默认根的 ~ 要展开')
	// 兜底收在这一步：空值与非字符串一律按没给算，调用方不再各自拼回退形态
	for (const blank of [undefined, null, '', '   ', 42]) {
		assert.deepEqual(resolveRoot(blank), resolveRoot(DEFAULT_MEMORY_ROOT), `${JSON.stringify(blank)} 应当作没给`)
	}
	// 相对根必须解析成绝对路径：读侧与写侧的基目录不同，不归一就是两套语义
	const relative = resolveRoot('./memory')
	assert.deepEqual(relative, resolveRoot(resolve('./memory')), '相对根按 cwd 解析')
	assert.ok(isAbsolute(relative.store), '子位置得是绝对路径')
	// 幂等是「一次归一」这句话成立的前提：已归一过的值再传进来结果不变
	assert.deepEqual(resolveRoot(resolveRoot('./memory').root), resolveRoot('./memory'), '对已绝对化的入参幂等')
	const 绝对根 = resolve('abs-memory-root')
	assert.equal(resolveRoot(绝对根).root, 绝对根, '绝对根原样透传')
	// 这格钉的是「空串不许静默变成进程 cwd」：expandHomePath 对空串原样透传，而 resolve('') 返回
	// cwd——归一链路一旦漏掉兜底，记忆根就悄悄变成当前工作目录，读写当场分家且不报错
	assert.notEqual(resolveRoot('').root, process.cwd(), '空串必须取默认根而不是进程 cwd')
})

test('expandHomePath：`~`、`~/`、`~\\` 三种写法都展开成家目录（与启动器同一口径），其余原样透传', () => {
	assert.equal(expandHomePath('~'), homedir())
	assert.equal(expandHomePath('~/.dsh'), join(homedir(), '.dsh'))
	// Windows 写法不展开不报错、只是走偏：resolve 会把 `~\x` 解析成当前目录下名为 ~ 的子目录
	assert.equal(expandHomePath('~\\.dsh'), join(homedir(), '.dsh'))
	assert.equal(expandHomePath('D:\\code'), 'D:\\code', '不以 ~ 开头的原样')
	// `~~` 是个普通名字，不是家目录
	assert.equal(expandHomePath('~~/x'), '~~/x')
	assert.equal(expandHomePath(''), '', '空串原样透传，兜底归调用方')
	assert.equal(expandHomePath(undefined), undefined)
})

test('memoryRootFromArg：记忆根与记忆目录两种写法都收（尾部分隔符不碍事），空值回落默认根', () => {
	assert.equal(memoryRootFromArg('D:\\code'), 'D:\\code', '记忆根原样')
	assert.equal(memoryRootFromArg('D:\\code\\memory'), 'D:\\code', '给记忆目录时根取其父目录（注入块头句的基目录就是记忆目录，照抄也收）')
	// 带尾部分隔符时 basename 仍是 memory、dirname 却还是 `…\memory`：不先去掉就会把记忆目录当成根，store 叠成 memory/memory
	assert.equal(memoryRootFromArg('D:\\code\\memory\\'), 'D:\\code')
	assert.equal(memoryRootFromArg('/srv/agent-data/memory/'), '/srv/agent-data')
	// 空值与缺参同形，但它是调用方写下来的实参：一律回落默认根，不 resolve 成进程 cwd
	for (const blank of [undefined, null, '', '   ', 42]) {
		assert.equal(memoryRootFromArg(blank), DEFAULT_MEMORY_ROOT, `${JSON.stringify(blank)} 应当作没给`)
	}
})

test('isEntryName：规范形＝小写 kebab 且非保留名，两侧条件缺一都算不得条目', () => {
	assert.equal(isEntryName('foo.md'), true)
	assert.equal(isEntryName('topic-0.md'), true, '数字与中划线是规范形的一部分')
	assert.equal(isEntryName('Foo.md'), false, '大写名不合 kebab 形')
	assert.equal(isEntryName('Bad_Name.md'), false, '下划线不合 kebab 形')
	assert.equal(isEntryName('note.txt'), false, '不是 Markdown 文件')
	assert.equal(isEntryName(undefined), false, '非字符串一律不算')
	// 现判据放行的三格：正则只管「首字符是字母数字、其后是字母数字与中划线」，尾中划线、连续
	// 中划线、纯数字都过。要紧的是别把「收紧到更严的 kebab 定义」当成顺手改——这三格是红点
	assert.equal(isEntryName('foo-.md'), true, '尾中划线：现判据放行')
	assert.equal(isEntryName('foo--bar.md'), true, '连续中划线：现判据放行')
	assert.equal(isEntryName('123.md'), true, '纯数字：现判据放行')
	// 这一格是本判据的第二半条件：memory.md 能过 kebab 正则，只有保留名排除拦得住；
	// 少了那半，退役的索引文件会以条目身份进索引
	assert.equal(isEntryName('memory.md'), false, '扣掉保留名条件即复活退役索引名')
	assert.equal(isEntryName('MEMORY.md'), false, '保留名排除＋大写名不合 kebab 形，两半各拦一道')
})

test('composeMemory：空的段安静省略（目录没建、建了没条目都一样）；两段都空返回空串（宿主滤除）', () => {
	const { root, store } = fixture('compose-empty-segments')
	assert.equal(composeMemory({ memoryRoot: root, machine: 'home' }), '', '两段都没条目＝空串')
	writeFileSync(join(store, 'a-topic.md'), entry('共享条目', '触发词'), 'utf8')
	const text = composeMemory({ memoryRoot: root, machine: 'home' })
	assert.ok(text.includes('## 共享（跨机同步）'))
	assert.ok(!text.includes('## 本机'), '本机段目录建了但没有条目＝该段省略，不注入只有标题的空块')
	const noDir = memoryTree(base, 'compose-machine-dir-absent')
	writeFileSync(join(noDir.store, 'a.md'), entry('共享条目', '触发词'), 'utf8')
	assert.ok(!composeMemory({ memoryRoot: noDir.root, machine: 'home' }).includes('## 本机'), '本机段目录还没建＝同样省略')
})

test('composeMemory：两段齐备时单串含头＋共享段＋本机段，块序正确', () => {
	const { root, store, machineDir } = fixture('compose-full')
	writeFileSync(join(store, 'a-topic.md'), entry('共享条目', '触发词／召回词'), 'utf8')
	writeFileSync(join(machineDir, 'b-topic.md'), entry('本机条目', '另一组触发词'), 'utf8')

	const text = composeMemory({ memoryRoot: root, machine: 'home' })
	const headerAt = text.indexOf('[记忆索引]')
	const sharedAt = text.indexOf('## 共享（跨机同步）')
	const machineAt = text.indexOf('## 本机（home）')
	assert.ok(headerAt !== -1 && sharedAt !== -1 && machineAt !== -1)
	assert.ok(headerAt < sharedAt && sharedAt < machineAt, '块序：头→共享→本机')
	assert.ok(text.includes(`基目录：${store}`) && text.includes(`基目录：${machineDir}`))
	assert.ok(text.includes('- [共享条目](a-topic.md) — 触发词／召回词'), '索引行由 frontmatter 派生')
	assert.ok(text.includes('- [本机条目](b-topic.md) — 另一组触发词'))
})

test('composeMemory：机器身份缺席、保留字 shared 或大写都当场抛（机器 id 恒在场，没有「未配置」这一档）', () => {
	const { root } = fixture('compose-machine-invalid')
	// 放行 shared 的症状不是报错：本机段与共享段落进同一个目录，注入块里共享段出现两遍、
	// 对机段整段漏装。校验收在 composeMemory 里而不是各调用方，离线自检那条路也绕不过
	assert.throws(() => composeMemory({ memoryRoot: root }), /未知机器 id/)
	assert.throws(() => composeMemory({ memoryRoot: root, machine: 'shared' }), /未知机器 id「shared」/)
	assert.throws(() => composeMemory({ memoryRoot: root, machine: 'Home' }), /未知机器 id「Home」/)
})

test('composeMemory：非本机段有条目时只出尾行不装索引（对机条目要看得见、但不占本机预算）', () => {
	const { root, store } = memoryTree(base, 'compose-other-machine')
	writeFileSync(join(store, 'a-topic.md'), entry('共享条目', '触发词'), 'utf8')
	mkdirSync(join(store, 'machines', 'office'), { recursive: true })
	writeFileSync(join(store, 'machines', 'office', 'peer-a.md'), entry('对机条目甲', '触发词'), 'utf8')
	writeFileSync(join(store, 'machines', 'office', 'peer-b.md'), entry('对机条目乙', '触发词'), 'utf8')
	const text = composeMemory({ memoryRoot: root, machine: 'home' })
	assert.ok(!text.includes('对机条目'), '别的机器的条目正文/索引行不进本机上下文')
	assert.ok(text.includes('另：machines/office 2 条未注入，可直接读文件'), '尾行报相对路径与条数——对机照这个形态直接读文件')
	// 空的对机段零信息量，不报（首跑时新建的 machines/<id>/ 就是这样）
	mkdirSync(join(store, 'machines', 'laptop'), { recursive: true })
	const 再装 = composeMemory({ memoryRoot: root, machine: 'home' })
	assert.ok(!再装.includes('machines/laptop'), '空段不占尾行——每台机器都建了目录时尾行会变成一串零')
})

test('composeMemory：条目名被目录占用 → onIssue 报 read-error、好条目照常', () => {
	// x.md 名字的目录：readdir 列出它、stat 判出非普通文件——确定性病态输入
	const { root, store } = fixture('compose-read-error')
	writeFileSync(join(store, 'good.md'), entry('好条目', '触发词'), 'utf8')
	mkdirSync(join(store, 'x.md'))
	const issues = []
	const text = composeMemory({ memoryRoot: root, machine: 'home', onIssue: (kind, path, detail) => issues.push([kind, path, detail]) })
	const readErrors = issues.filter(([kind]) => kind === 'read-error')
	assert.equal(readErrors.length, 1)
	assert.ok(readErrors[0][1].endsWith('x.md'))
	assert.ok(readErrors[0][2].length > 0, 'detail 携带错误信息')
	assert.ok(text.includes('- [好条目](good.md) — 触发词'), '邻近病态条目不得牵连好条目')
})

test('composeMemory：frontmatter 不合规（缺失、多余键、type 值域外）→ onIssue 报 entry-frontmatter、该条目不进索引，好条目不受牵连', () => {
	const { root, store } = fixture('compose-bad-fm')
	writeFileSync(join(store, 'good.md'), entry('好条目', '触发词'), 'utf8')
	writeFileSync(join(store, 'bare.md'), '# 光有标题\n\n没有 frontmatter\n', 'utf8')
	writeFileSync(join(store, 'extra.md'), '---\nname: extra\ntitle: 多余键\ndescription: 触发词\n---\n\n正文\n', 'utf8')
	writeFileSync(join(store, 'typed.md'), entry('值域外', '触发词', '正文', 'note'), 'utf8')
	const issues = []
	const text = composeMemory({ memoryRoot: root, machine: 'home', onIssue: (kind, path, detail) => issues.push([kind, path, detail]) })
	const reported = issues.filter(([kind]) => kind === 'entry-frontmatter')
	assert.deepEqual(reported.map(([, path]) => basename(path)).sort(), ['bare.md', 'extra.md', 'typed.md'], '三种不合规各报到文件名')
	assert.ok(reported.some(([, path, detail]) => path.endsWith('extra.md') && detail.includes('多余键')))
	assert.ok(reported.some(([, path, detail]) => path.endsWith('typed.md') && /type 须为/.test(detail)), '值域外的 type：报错句点出合法值域，写的人照着改得动')
	assert.ok(text.includes('- [好条目](good.md) — 触发词'), '邻近好条目不受牵连')
	assert.ok(!text.includes('bare.md') && !text.includes('extra.md') && !text.includes('typed.md'), '不合规条目不占索引行')
})

test('composeMemory：条目头跨一个分块边界且边界劈开三字节汉字，派生行仍逐字正确', () => {
	const { root, store } = fixture('compose-head-chunk')
	// 围栏要落在第二块里（头长到块边界开外），并把一个三字节汉字压在块边界上：前段用 ASCII
	// 铺到边界前 2 字节，那之后第一个字符就是那个字，占 [边界-2, 边界+1) 号字节。偏移从
	// HEAD_CHUNK_BYTES 算而不是写死——写死的话块大小一改夹具整个落进同一块，用例照样绿
	const cut = HEAD_CHUNK_BYTES
	const prefix = '---\ntitle: 长条目\ndescription: '
	const description = `${'x'.repeat(cut - 2 - Buffer.byteLength(prefix, 'utf8'))}${'汉'.repeat(64)}`
	writeFileSync(join(store, 'long.md'), entry('长条目', description), 'utf8')
	const bytes = readFileSync(join(store, 'long.md'))
	assert.deepEqual(bytes.subarray(cut - 2, cut + 1), Buffer.from('汉', 'utf8'), '夹具自证：那个字确实被块边界劈开（否则这条只是普通用例）')
	assert.ok(bytes.length > cut, '头部确实跨过第一块')
	const issues = []
	const text = composeMemory({ memoryRoot: root, machine: 'home', onIssue: (kind, path, detail) => issues.push([kind, path, detail]) })
	// 头读若只取一块就收工，围栏在窗外，解析会判不合规并报 entry-frontmatter
	assert.deepEqual(issues, [], `跨块头读出问题会报 issue，实际 ${JSON.stringify(issues)}`)
	assert.ok(text.includes(`- [长条目](long.md) — ${description}`), '派生行须与 description 逐字相同')
	assert.ok(!text.includes('�'), '半个字不许变成替换符')
})

test('composeMemory：原地改写条目（只改文件内容，不动增删改名）下一趟即新', () => {
	const { root, store } = fixture('compose-rewrite-entry')
	const path = join(store, 'kept.md')
	writeFileSync(path, entry('原标题', '原触发词'), 'utf8')
	const first = composeMemory({ memoryRoot: root, machine: 'home' })
	assert.ok(first.includes('- [原标题](kept.md) — 原触发词'), '改写前旧标题旧触发词在场')
	// 原地改写：只动文件内容，不增不删不改名——记忆更新的主流形态（同主题条目并节）。
	// 早先版本在装配入口留过上一次算出的块，触发词要等下一次增删改名才换血；这条钉「每趟现读现算」
	writeFileSync(path, entry('新标题', '新触发词'), 'utf8')
	const second = composeMemory({ memoryRoot: root, machine: 'home' })
	assert.ok(second.includes('- [新标题](kept.md) — 新触发词'), '原地改写下一趟即新：触发词当场换血')
	assert.ok(!second.includes('原触发词'), '旧触发词不得残留')
})

test('composeMemory：CRLF 条目照样派生（家机 git checkout 的换行不得让围栏判空）', () => {
	const { root, store } = memoryTree(base, 'compose-crlf')
	writeFileSync(join(store, 'crlf.md'), entry('窗口条目', '触发词／召回').replace(/\n/g, '\r\n'), 'utf8')
	const text = composeMemory({ memoryRoot: root, machine: 'home' })
	assert.ok(text.includes('- [窗口条目](crlf.md) — 触发词／召回'), 'CRLF 下 frontmatter 围栏必须仍判为闭合')
})

test('composeMemory：索引行按文件名排序（readdir 顺序不作数，逐次装配须可比）', () => {
	const { root, store } = memoryTree(base, 'compose-order')
	for (const name of ['zebra.md', 'alpha.md', 'middle.md']) writeFileSync(join(store, name), entry(name.slice(0, 5), '触发词'), 'utf8')
	const order = [...composeMemory({ memoryRoot: root, machine: 'home' }).matchAll(/^- \[[^\]]+\]\(([^)]+)\)/gm)].map((m) => m[1])
	assert.deepEqual(order, ['alpha.md', 'middle.md', 'zebra.md'])
})

test('composeMemory：非 kebab 名的 .md 文件零注入（Foo.md 不进索引，foo.md 照常）', () => {
	// 两条名字分住两个段：大小写不敏感的文件系统上同一目录里的 Foo.md 与 foo.md 是同一个
	// 文件，同目录造＝互相覆盖，这条用例就验不到非 kebab 那一半
	const { root, store, machineDir } = memoryTree(base, 'compose-non-kebab', 'home')
	writeFileSync(join(store, 'Foo.md'), entry('大写条目', '触发词'), 'utf8')
	writeFileSync(join(machineDir, 'foo.md'), entry('小写条目', '触发词'), 'utf8')
	const text = composeMemory({ memoryRoot: root, machine: 'home' })
	assert.ok(text.includes('- [小写条目](foo.md) — 触发词'), '规范形的条目照常进索引：收紧读侧判据不是把整段扫没了')
	assert.ok(!text.includes('大写条目') && !text.includes('Foo.md'), '非 kebab 名零注入：读侧与写侧同一份判据')
})

/* ===================== 索引预算 ===================== */

test('applyIndexBudget：超行预算截断并显式标注', () => {
	const text = Array.from({ length: INDEX_LINE_BUDGET + 5 }, (_, i) => `line-${i}`).join('\n')
	const r = applyIndexBudget(text)
	assert.equal(r.truncated, true)
	assert.ok(r.text.includes(`原文 ${INDEX_LINE_BUDGET + 5} 行`))
	assert.ok(r.text.includes(`仅注入前 ${INDEX_LINE_BUDGET} 行`))
	assert.ok(!r.text.includes(`line-${INDEX_LINE_BUDGET}`), '截断后不含超预算的第一行')
})

/** 注入串＝正文段（行尾 … 已在其中）＋块尾截断标注。 */
const 注入正文段 = (text) => text.replace(/\n\n…（索引超预算截断[\s\S]*\n$/, '')

test('applyIndexBudget：行数达标但超字符预算走字符截断，切点回退到行边界', () => {
	// 行数取满预算内、每行长度使总量越字符预算：行/字符两条分支必须各自可达，
	// 只测其中一条会让另一条退化成永远不走的死分支
	const perLine = Math.ceil(INDEX_CHAR_BUDGET / INDEX_LINE_BUDGET) + 20
	const text = Array.from({ length: INDEX_LINE_BUDGET }, () => '字'.repeat(perLine)).join('\n')
	const r = applyIndexBudget(text)
	assert.equal(r.truncated, true)
	assert.ok(r.text.includes('仅注入前'))
	const injected = 注入正文段(r.text)
	assert.ok(injected.endsWith('…'), '行尾留 … 标出切点')
	const 原文行 = new Set(text.split('\n'))
	assert.ok(injected.replace(/…$/, '').split('\n').every((line) => 原文行.has(line)), '注入段每一行都是原文整行，无半行碎片')
})

test('applyIndexBudget：恰满行数＋尾换行不误报（生成器产物形态）', () => {
	const text = `${Array.from({ length: INDEX_LINE_BUDGET }, (_, i) => `- [e${i}](e${i}.md) — x`).join('\n')}\n`
	const r = applyIndexBudget(text)
	assert.equal(r.truncated, false)
	assert.equal(r.origLines, INDEX_LINE_BUDGET)
})

test('composeMemory：逐段截断真发生 → 块尾收一句总的（几段、切在哪一重）；没截断就不出现那行', () => {
	const { root, store, machineDir } = fixture('compose-cut-note')
	for (let i = 0; i < INDEX_LINE_BUDGET + 4; i += 1) {
		writeFileSync(join(store, `h${String(i).padStart(3, '0')}.md`), entry(`共享${i}`, '触发词'), 'utf8')
		writeFileSync(join(machineDir, `w${String(i).padStart(3, '0')}.md`), entry(`本机${i}`, '触发词'), 'utf8')
	}
	const 两段都切 = composeMemory({ memoryRoot: root, machine: 'home' })
	assert.match(
		两段都切,
		new RegExp(`（本次注入有 2 段索引超预算已截断：共享（跨机同步） \\d+→${INDEX_LINE_BUDGET} 行、本机（home） \\d+→${INDEX_LINE_BUDGET} 行——跑 node D:\\\\code\\\\repos\\\\dsh-toolbox\\\\scripts\\\\check-memory-index\\.mjs <记忆根> \\[机器id\\] 定位收敛）\\s*$`, 'u'),
		'块尾那行是本块唯一的整体结论位：报段数、报段、报切在哪一重',
	)

	// 只剩一段超、另一段非空但不超：句里只报超的那段——非空未超的段进不进这句是这段的靶心
	// （若把「没被切的段不进那句」改成无条件收录，这句会多出本机段与错误的段数）
	for (let i = 0; i < 4; i += 1) writeFileSync(join(machineDir, `w-keep${i}.md`), entry(`本机保留${i}`, '触发词'), 'utf8')
	for (let i = 0; i < INDEX_LINE_BUDGET + 4; i += 1) rmSync(join(machineDir, `w${String(i).padStart(3, '0')}.md`))
	const 只切共享 = composeMemory({ memoryRoot: root, machine: 'home' })
	assert.match(只切共享, /本次注入有 1 段索引超预算已截断：共享（跨机同步）/, '段数是逐段数出来的，不是固定文案')
	const 截断句 = 只切共享.split('\n').find((line) => line.includes('本次注入有'))
	assert.ok(截断句 !== undefined && !截断句.includes('本机'), '非空但没被切的段不进截断句——本机段此刻有 4 条在装、只是没超预算（段标题照常在场，别拿整块文本判）')

	// 一段都没切：这行整个不出现（它说的是「真发生过」，没发生就不该占块尾一行）
	for (let i = 0; i < INDEX_LINE_BUDGET + 4; i += 1) rmSync(join(store, `h${String(i).padStart(3, '0')}.md`))
	const 没切 = composeMemory({ memoryRoot: root, machine: 'home' })
	assert.ok(没切.includes('[记忆索引]'), '块照常装')
	assert.ok(!没切.includes('本次注入有'), '没有截断就不出截断告警——常驻材料里那行每次都出现，等于每次都教人忽略它')
})
