/**
 * memory-read-idle.mjs 与 read-idle.mjs 的单测：纯函数直测，脚本走子进程跑真的。
 *
 * 钉四件事——口径（哪些读取算数、相对路径怎么对上条目、闲置怎么算、对机段不列）；产物形态（清单是
 * 能读回的 xlsx：列宽按内容定、天数与次数是数值、首行冻结；摘要只列前几条）；假绿的死法都必须
 * 非 0 退出且不出清单（日志版本比认得的新、一份日志都认不出、日志目录不在、记忆根扫到 0 条、
 * 参数给错）；读不了的日志分三类跳过并在摘要里报数点名（读不了、旧格式、认不出首行）。
 * 语料在临时目录里现造：会话日志按 DSH 的落盘形态现压（zstd 帧），仓库外的真实日志不进测试。
 *
 * 夹具的时间一律取「整数天＋半天」：闲置天数按整天向下取整，离整天半天以上的夹具不随
 * 用例从铺现场到脚本跑起来的那几秒漂。压缩帧那几条用例要 Node ≥ 22.15 的内置 zstd，老版本跳过。
 * 读回清单与脚本用同一个 exceljs（本仓 devDependencies）：这里测的是「脚本往表里放了什么」，
 * 不是这个库本身写得好不好。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, utimesSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import * as zlib from 'node:zlib'
import ExcelJS from 'exceljs'
import { SHARED_SEGMENT } from '../lib/memory/core.js'
import { currentMachineId } from '../lib/memory/host.js'
import { SUMMARY_TOP, buildWorkbook, computeRows, readOptions, storeKeyOf } from '../scripts/read-idle.mjs'
import { entry, memoryTree, tempRoot, SCRIPTS_DIR } from './helpers.js'

const scriptPath = join(SCRIPTS_DIR, 'memory-read-idle.mjs')
const machine = currentMachineId()
const DAY = 86_400_000
const HALF = DAY / 2
const HOUR = 3_600_000
const zstdSkip = typeof zlib.zstdCompressSync === 'function' ? false : '要 Node ≥ 22.15 的内置 zstd 才能现压会话日志'

const pad = (number) => String(number).padStart(2, '0')
const ymd = (date) => `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
const stamp = (ms) => {
	const date = new Date(ms)
	return `${ymd(date)} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

/** 起子进程跑脚本（模块＋薄壳两层，被直接运行就跑薄壳）。env 覆盖给「缺省日志目录跟 DSH_HOME 走」那条。 */
function runScript(args, env = {}) {
	const result = spawnSync(process.execPath, [scriptPath, ...args], { encoding: 'utf8', env: { ...process.env, ...env } })
	assert.equal(result.error, undefined, `脚本起不来：${result.error?.message ?? ''}`)
	return { code: result.status, stdout: result.stdout, stderr: result.stderr }
}

/** 读回清单：工作表名、表头、各行单元格（表格里没写的格读回是 undefined，统一成空串）。 */
async function readSheet(path) {
	const workbook = new ExcelJS.Workbook()
	await workbook.xlsx.readFile(path)
	const sheet = workbook.getWorksheet(1)
	const cells = (row) => sheet.getRow(row).values.slice(1).map((value) => value ?? '')
	return {
		sheet,
		name: sheet.name,
		header: cells(1),
		rows: Array.from({ length: sheet.actualRowCount - 1 }, (_, index) => cells(index + 2)),
	}
}

/**
 * 铺一个记忆库：共享段两条、本机段两条、对机段一条，外加一条读不动的条目（非法 UTF-8）。
 * 改动时间刻意与读取时间错开，让「从最后读取与最后改动里取晚的」判得出来。
 */
function seedSite(base, name, now) {
	const { root, store } = memoryTree(base, name, machine)
	const put = (dir, file, title, mtime) => {
		mkdirSync(dir, { recursive: true })
		const path = join(dir, file)
		writeFileSync(path, entry(title, '触发词'), 'utf8')
		utimesSync(path, new Date(mtime), new Date(mtime))
	}
	const machineDir = join(store, 'machines', machine)
	put(store, 'shared-a.md', '共享甲, 带"引号"', now - 20 * DAY - HALF)
	put(store, 'shared-never.md', '共享乙', now - 2 * DAY - HALF)
	put(machineDir, 'own-a.md', '本机甲', now - 40 * DAY - HALF)
	put(machineDir, 'own-never.md', '本机乙', now - 5 * DAY - HALF)
	put(join(store, 'machines', 'other'), 'other-a.md', '对机甲', now - DAY - HALF)
	writeFileSync(join(machineDir, 'broken.md'), Buffer.concat([Buffer.from('---\ntitle: '), Buffer.from([0xff]), Buffer.from('\ndescription: 触发词\ntype: project\n---\n正文\n')]))
	return { root, store }
}

const callId = () => `call-${Math.random().toString(16).slice(2)}`
/** DSH 落盘的读取事件两种：直接调 read（arguments 是 JSON 串）与 run_code 内调（arguments 是对象）。 */
const readCall = (time, file) =>
	JSON.stringify({ type: 'tool/call', seq: 1, time, data: { turn: 1, step: 1, callId: callId(), name: 'read', arguments: JSON.stringify({ file_path: file }) } })
const readInRunCode = (time, file) =>
	JSON.stringify({ type: 'tool/ptc-dispatch-start', seq: 2, time, data: { rootCallId: 'c', parentCallId: 'c', subCallId: 'c:ptc:1', name: 'read', arguments: { file_path: file } } })
const otherCall = (time, name, file) =>
	JSON.stringify({ type: 'tool/call', seq: 3, time, data: { turn: 1, step: 1, callId: callId(), name, arguments: JSON.stringify({ file_path: file, pattern: 'x' }) } })

const logText = (id, createdAt, events, { version = 4, cwd = 'D:\\code' } = {}) =>
	[
		JSON.stringify({ type: 'session', version, id: `session-${id}`, createdAt, cwd, isSeeded: false, delegationDepth: 0, agentPreset: 'standard' }),
		...events,
	].join('\n') + '\n'

/**
 * 铺一份会话日志：首行会话头＋事件行，按 DSH 的落盘形态压成 zstd 帧。blank 铺一个空文件；
 * rawText 给了就不拼会话头、原样写（造「认不出首行」的日志）；keep 是压好的帧保留多少
 * （造写到一半的日志）。
 */
function seedLog(sessionsDir, workspace, id, { version = 4, createdAt, events = [], compressed = true, blank = false, cwd = 'D:\\code', rawText, keep = 1, name } = {}) {
	const dir = join(sessionsDir, workspace, `session-${id}`)
	mkdirSync(dir, { recursive: true })
	const file = join(dir, name ?? (compressed ? 'session.v4.jsonl.zstd' : 'session.v4.jsonl'))
	if (blank) return writeFileSync(file, '')
	const text = rawText ?? logText(id, createdAt, events, { version, cwd })
	if (!compressed) return writeFileSync(file, text)
	const whole = zlib.zstdCompressSync(Buffer.from(text, 'utf8'))
	writeFileSync(file, whole.subarray(0, Math.floor(whole.length * keep)))
}

/** 模型消息行（不是读取事件）：zstd 按约 128KB 分块，几千行才够让一份日志跨多个块。 */
const fillerLines = (count) =>
	Array.from({ length: count }, (_, index) => JSON.stringify({ type: 'message', seq: index + 2, time: 0, data: { text: 'x'.repeat(100) } }))

/** 本机段再铺 N 条从未被读过的条目，闲置天数各相差一天（第 k 条闲置 k 天）。 */
function seedBulk(store, now, count) {
	const dir = join(store, 'machines', machine)
	for (let k = 1; k <= count; k += 1) {
		const path = join(dir, `bulk-${pad(k)}.md`)
		writeFileSync(path, entry(`批量条目${k}`, '触发词'), 'utf8')
		utimesSync(path, new Date(now - k * DAY - HALF), new Date(now - k * DAY - HALF))
	}
}

test('storeKeyOf：绝对路径取最后一个 /memory/ 之后的相对键；相对路径按会话头的工作目录拼；大小写与斜杠归一；不是记忆路径的返回 null', () => {
	assert.equal(storeKeyOf('D:\\code\\memory\\shared-a.md'), 'shared-a.md')
	assert.equal(storeKeyOf('D:/code/memory/Machines/Home/Own-A.md'), 'machines/home/own-a.md', '路径两侧同折小写')
	assert.equal(storeKeyOf('C:/Users/x/AppData/Local/Temp/ad-wt/w5/memory/machines/home/own-a.md'), 'machines/home/own-a.md', '工作树副本按 store 内相对键与现仓根对成同一条')
	assert.equal(storeKeyOf('repos/agent-data/memory/machines/home/own-a.md', 'D:\\code'), 'machines/home/own-a.md', '相对路径从会话的工作目录起算')
	assert.equal(storeKeyOf('memory\\shared-a.md', 'D:\\code'), 'shared-a.md', 'Windows 写法的相对路径同收')
	assert.equal(storeKeyOf('memory/shared-a.md'), null, '头里没有工作目录时不猜相对路径的基点')
	assert.equal(storeKeyOf('D:/code/memory'), null, '目录本身不是读取目标')
	assert.equal(storeKeyOf('D:/elsewhere/notes.md'), null, '记忆库之外的文件')
})

test('computeRows：闲置从最后读取与最后改动里取晚的起算，从未读过按改动时间；按闲置天数降序，同天数按改动时间早者先、再按名字序；未来的改动时间截到 0', () => {
	const now = 100 * DAY
	const own = (key, mtimeMs) => ({ key, name: key, segment: SHARED_SEGMENT, mtimeMs })
	const rows = computeRows(
		[
			own('a.md', now - 20 * DAY),
			own('b.md', now - 2 * DAY),
			own('c.md', now - 7 * DAY),
			own('d.md', now + DAY),
			own('e.md', now - 3 * DAY - HOUR),
			own('f.md', now - 7 * DAY - HOUR),
			own('g.md', now - 7 * DAY),
		],
		new Map([
			['a.md', { last: now - 3 * DAY, count: 2 }],
			['b.md', { last: now - 30 * DAY, count: 1 }],
		]),
		now,
	)
	// a：3 天前读过、比 20 天前的改动晚 → 3；b：30 天前读过但 2 天前改过 → 2；c／f／g：从未读 → 7；e：从未读 → 3；d：改动时间在未来 → 0
	assert.deepEqual(
		rows.map((row) => [row.name, row.idleDays, row.readCount]),
		[
			['f.md', 7, 0],
			['c.md', 7, 0],
			['g.md', 7, 0],
			['a.md', 3, 2],
			['e.md', 3, 0],
			['b.md', 2, 1],
			['d.md', 0, 0],
		],
	)
	assert.equal(rows[0].lastRead, null)
	assert.equal(rows[3].lastRead, now - 3 * DAY)
})

test('buildWorkbook：表头七列、天数与次数是数值、其余是文本；列宽按内容定（中文算两格，下限 6 上限 60）；首行冻结', async () => {
	const row = (extra) => ({
		idleDays: 3,
		lastRead: null,
		readCount: 0,
		mtimeMs: new Date(2026, 0, 2, 3, 4).getTime(),
		segment: SHARED_SEGMENT,
		name: 'a.md',
		title: '甲',
		...extra,
	})
	const workbook = await buildWorkbook([
		row({ title: '共享甲, 带"引号"' }),
		row({ idleDays: 120, lastRead: new Date(2026, 0, 2, 3, 4).getTime(), readCount: 12, title: '很'.repeat(80) }),
	])
	const back = new ExcelJS.Workbook()
	await back.xlsx.load(await workbook.xlsx.writeBuffer())
	const sheet = back.getWorksheet(1)
	assert.equal(sheet.name, '记忆读取闲置清单')
	assert.deepEqual(sheet.getRow(1).values.slice(1), ['闲置天数', '最后读取', '读取次数', '最后改动', '分段', '文件', '标题'])
	assert.deepEqual(sheet.getRow(2).values.slice(1), [3, '从未读取', 0, '2026-01-02 03:04', '共享', 'a.md', '共享甲, 带"引号"'])
	assert.deepEqual(sheet.getRow(3).values.slice(1), [120, '2026-01-02 03:04', 12, '2026-01-02 03:04', '共享', 'a.md', '很'.repeat(80)])
	assert.equal(sheet.getCell('A2').type, ExcelJS.ValueType.Number, '天数是数值格，表格里能排序')
	assert.equal(sheet.getCell('B2').type, ExcelJS.ValueType.String, '时间是文本格，不随时区与显示格式变样')
	// 闲置天数：最宽是表头（8）→ 10；时间列 16 → 18；分段与文件列只有 4 → 下限 6；标题 160 格 → 上限 60
	assert.deepEqual(sheet.columns.map((column) => column.width), [10, 18, 10, 18, 6, 6, 60])
	assert.deepEqual(
		sheet.views.map((view) => [view.state, view.ySplit]),
		[['frozen', 1]],
		'首行冻结：往下滚时列名不跟着走',
	)
})

test('readOptions：记忆根双形与体检同口径，日志目录跟 DSH_HOME（开头的 ~ 会展开），输出目录缺省落记忆根下的 实施方案/；参数给错当场报错', () => {
	// 只解析参数不碰盘，取一个不存在的绝对路径当基座即可（盘符相对路径会被 resolve 按「该盘当前目录」展开）
	const base = join(tmpdir(), 'read-idle-opt')
	const options = readOptions(['node', 'x', join(base, 'site', 'memory')], { DSH_HOME: join(base, 'home-x') })
	assert.equal(options.memoryRoot, join(base, 'site'), '给记忆目录时根取其父目录')
	assert.equal(options.machine, machine, '机器身份取主机名归一化，与注入侧同一份')
	assert.equal(options.sessionsDir, join(base, 'home-x', 'sessions'))
	assert.equal(options.outDir, join(base, 'site', '实施方案'))
	assert.deepEqual(Object.keys(options).sort(), ['machine', 'memoryRoot', 'outDir', 'sessionsDir'], '没有筛选参数：表按闲置天数排好，筛在表格软件里做')
	// 空白的 DSH_HOME 当没设（启动器同一口径）：家目录落到 ~/.dsh，而不是把空白 resolve 成当前目录
	assert.equal(readOptions(['node', 'x'], { DSH_HOME: '   ' }).sessionsDir, join(homedir(), '.dsh', 'sessions'))
	assert.equal(readOptions(['node', 'x'], { DSH_HOME: '~\\.dsh-x' }).sessionsDir, join(homedir(), '.dsh-x', 'sessions'), '开头的 ~ 要展开：不展开时 resolve 把它当成当前目录下名为 ~ 的子目录')
	assert.throws(() => readOptions(['node', 'x', '--sessions']), /后面要跟一个值/)
	assert.throws(() => readOptions(['node', 'x', '--out', 'a', '--out', 'b']), /--out 给了两次（「a」「b」）/)
	assert.throws(() => readOptions(['node', 'x', '--days', '3']), /不认识的参数「--days」/)
	// 不认识的参数当场报错：被悄悄忽略的参数等于换了一份口径
	assert.throws(() => readOptions(['node', 'x', '--nope', '1']), /不认识的参数「--nope」/)
	assert.throws(() => readOptions(['node', 'x', 'D:\\a', 'home']), /只收一个位置实参（记忆根或记忆目录），实得 2 个/)
})

test('口径与产物：read 直接调、run_code 内调、相对路径都算，按 store 内相对键对条目，对机段不列；清单是能读回的 xlsx；三类读不了的日志跳过并点名', { skip: zstdSkip }, async (t) => {
	const now = Date.now()
	const base = tempRoot(t, 'read-idle-site')
	const { root, store } = seedSite(base, 'site', now)
	const sessionsDir = join(base, 'sessions')
	const outDir = join(base, 'out')
	seedLog(sessionsDir, 'ws-a', 'one', {
		createdAt: now - 50 * DAY,
		cwd: root,
		events: [
			readCall(now - 10 * DAY - HALF, join(store, 'shared-a.md')),
			readCall(now - 10 * DAY - HALF, `C:/Users/x/AppData/Local/Temp/ad-wt/w5/memory/machines/${machine}/own-a.md`),
			readInRunCode(now - 3 * DAY - HALF, join(store, 'machines', machine, 'own-a.md')),
			// 相对路径从会话头里的工作目录起算（read 的相对路径就是从工作区根起的），两种斜杠写法都收
			readCall(now - 9 * DAY, 'memory/shared-a.md'),
			readCall(now - 9 * DAY, `memory\\machines\\${machine}\\own-a.md`),
			// 下面五种都不计入：grep 带出的行、对机段的条目、已改名的旧条目、记忆库之外的文件、相对但读的不是记忆
			otherCall(now - HOUR, 'grep', join(store, 'shared-a.md')),
			readCall(now - HOUR, join(store, 'machines', 'other', 'other-a.md')),
			readCall(now - HOUR, join(store, 'machines', machine, 'renamed-old.md')),
			readCall(now - HOUR, 'D:/elsewhere/notes.md'),
			readCall(now - HOUR, 'README.md'),
		],
	})
	// 未压缩的落盘形态（compression: none）照样读
	seedLog(sessionsDir, 'ws-b', 'two', { createdAt: now - 8 * DAY, events: [readCall(now - 4 * DAY - HALF, join(store, 'shared-a.md'))], compressed: false })
	// 空的未压缩日志：没有会话头，既不算会话也不算读不了
	seedLog(sessionsDir, 'ws-b', 'blank', { createdAt: now, blank: true, compressed: false })
	// 写了一半的 zstd 帧（只有会话头）：跳过并报数
	seedLog(sessionsDir, 'ws-c', 'torn-small', { createdAt: now, events: [], keep: 0.5 })
	// 写到一半的大日志：出错前已解出的那段读取照算（读的是 own-never），这份日志本身进跳过计数
	seedLog(sessionsDir, 'ws-d', 'torn-big', {
		createdAt: now - 30 * DAY,
		cwd: root,
		events: [readCall(now - DAY - HALF, join(store, 'machines', machine, 'own-never.md')), ...fillerLines(6000)],
		keep: 0.5,
	})
	// 升级 DSH 前留下的旧格式日志：跳过并报数，里面的读取不算（shared-never 仍是「从未读取」）
	seedLog(sessionsDir, 'ws-e', 'old-v3', {
		version: 3,
		name: 'session.v3.jsonl',
		createdAt: now,
		events: [readCall(now - HOUR, join(store, 'shared-never.md'))],
		compressed: false,
	})
	// 首行不是会话头的日志：跳过并报数
	seedLog(sessionsDir, 'ws-f', 'unknown', { rawText: '{"type":"whatever"}\n{"type":"tool/call","time":1,"data":{"name":"read"}}\n', compressed: false })

	const { code, stdout, stderr } = runScript([root, '--sessions', sessionsDir, '--out', outDir])
	assert.equal(code, 0, `合规现场须退出 0：\n${stdout}\n${stderr}`)
	const sheetPath = join(outDir, `记忆读取闲置清单-${ymd(new Date())}.xlsx`)
	assert.ok(existsSync(sheetPath), `清单须按「名字-日期.xlsx」落在输出目录：${stderr}`)
	const { name, header, rows } = await readSheet(sheetPath)
	assert.equal(name, '记忆读取闲置清单')
	assert.deepEqual(header, ['闲置天数', '最后读取', '读取次数', '最后改动', '分段', '文件', '标题'])
	// shared-a：直接调＋相对路径＋未压缩那份共 3 次，最后一次 4 天半前，改动在 20 天半前 → 闲置 4
	// own-a：工作树副本＋run_code 内调＋相对路径共 3 次，最后一次 3 天半前 → 闲置 3
	// own-never：只在写到一半的那份日志里被读过，1 天半前 → 闲置 1；shared-never 两条从未读过的按改动时间
	assert.deepEqual(rows, [
		[4, stamp(now - 4 * DAY - HALF), 3, stamp(now - 20 * DAY - HALF), '共享', 'shared-a.md', '共享甲, 带"引号"'],
		[3, stamp(now - 3 * DAY - HALF), 3, stamp(now - 40 * DAY - HALF), '本机', 'own-a.md', '本机甲'],
		[2, '从未读取', 0, stamp(now - 2 * DAY - HALF), '共享', 'shared-never.md', '共享乙'],
		[1, stamp(now - DAY - HALF), 1, stamp(now - 5 * DAY - HALF), '本机', 'own-never.md', '本机乙'],
	])
	assert.ok(!stdout.includes('other-a.md'), `对机段的条目不列：\n${stdout}`)
	assert.ok(!stdout.includes('broken.md'), `读不动的条目不列：\n${stdout}`)
	assert.ok(stdout.includes(`范围：共享段 2 条＋本机段 2 条（${machine}）`), stdout)
	assert.ok(stdout.includes(`日志：${sessionsDir}，2 个会话（含子代理），最早 ${ymd(new Date(now - 50 * DAY))}`), `日志目录与最早会话要印出来：\n${stdout}`)
	assert.ok(
		stdout.includes('闲置分布（共 4 条）：>90 天 0 条 ｜ 61–90 天 0 条 ｜ 31–60 天 0 条 ｜ ≤30 天 4 条（其中从未读取 1 条）'),
		`档界要写成 61–90／31–60（上下档界各取一个数）：\n${stdout}`,
	)
	assert.ok(/⚠ 跳过 2 份读不了的日志（多半正在写），例：.*session-torn-(?:small|big).*session\.v4\.jsonl\.zstd（.+）/.test(stdout), `读不了的日志要报数并点名文件：\n${stdout}`)
	assert.ok(/⚠ 跳过 1 份旧格式日志（v3 1 份）——升级前的读取不在内，例：.*session-old-v3/.test(stdout), `旧格式日志要报数并点名文件：\n${stdout}`)
	assert.ok(/⚠ 跳过 1 份认不出首行的日志，例：.*session-unknown/.test(stdout), `认不出首行的日志要报数并点名文件：\n${stdout}`)
	assert.ok(stdout.includes('⚠ 1 条读不动的条目未列入'), `读不动的条目要在摘要里报数：\n${stdout}`)
	assert.ok(stdout.includes(`完整清单：${sheetPath}`), stdout)
})

test('摘要只列最久没读的前 N 条、全表在文件里；--days 已去掉，当不认识的参数报错', async (t) => {
	const now = Date.now()
	const base = tempRoot(t, 'read-idle-bulk')
	const { root, store } = memoryTree(base, 'site', machine)
	seedBulk(store, now, 12)
	const sessionsDir = join(base, 'sessions')
	seedLog(sessionsDir, 'ws', 'one', { createdAt: now - 30 * DAY, events: [], compressed: false })
	const outDir = join(base, 'out')

	const full = runScript([root, '--sessions', sessionsDir, '--out', outDir])
	assert.equal(full.code, 0, `须退出 0：\n${full.stdout}\n${full.stderr}`)
	const tableRows = (stdout) => stdout.split('\n').filter((line) => /^\d+\t/.test(line))
	assert.equal(tableRows(full.stdout).length, SUMMARY_TOP, `摘要表只列前 ${SUMMARY_TOP} 条：\n${full.stdout}`)
	assert.equal(tableRows(full.stdout)[0].split('\t')[0], '12', '最久没读的排第一')
	assert.ok(full.stdout.split('\n').length <= SUMMARY_TOP + 8, `摘要是给对话看的，不得随条目数涨：\n${full.stdout}`)
	const { rows } = await readSheet(join(outDir, `记忆读取闲置清单-${ymd(new Date())}.xlsx`))
	assert.deepEqual(
		rows.map((row) => row[0]),
		[12, 11, 10, 9, 8, 7, 6, 5, 4, 3, 2, 1],
		'全表 12 条进文件、按闲置天数降序，摘要只列前 10 条',
	)

	// 带筛选的参数会把当天的全表覆盖成筛选版：它不再是一个选项，给了就报错
	const filtered = runScript([root, '--sessions', sessionsDir, '--days', '6'])
	assert.equal(filtered.code, 1, filtered.stdout)
	assert.ok(filtered.stderr.includes('不认识的参数「--days」'), filtered.stderr)
})

test('日志格式比认得的新：非 0 退出、报出是哪个版本哪个文件，且不出清单', (t) => {
	const now = Date.now()
	const base = tempRoot(t, 'read-idle-version')
	const { root, store } = memoryTree(base, 'site', machine)
	writeFileSync(join(store, 'shared-a.md'), entry('共享甲', '触发词'), 'utf8')
	const sessionsDir = join(base, 'sessions')
	const outDir = join(base, 'out')
	seedLog(sessionsDir, 'ws', 'good', { createdAt: now, events: [], compressed: false })
	seedLog(sessionsDir, 'ws', 'future', { createdAt: now, events: [], compressed: false, version: 99 })
	const { code, stdout, stderr } = runScript([root, '--sessions', sessionsDir, '--out', outDir])
	assert.equal(code, 1, `读不懂的日志不得带着出清单：\n${stdout}`)
	assert.ok(stderr.includes('v99') && stderr.includes('只认得到 v4'), `要报出实际版本与本脚本认得的版本：\n${stderr}`)
	assert.ok(stderr.includes('session-future'), `要点名是哪个文件：\n${stderr}`)
	assert.ok(!existsSync(outDir), '出错的那一次不留半份清单')
})

test('日志一份都认不出会话头：非 0 退出（静默算成「没有任何读取」会把每条都报成很久没读）', (t) => {
	const base = tempRoot(t, 'read-idle-none-known')
	const { root, store } = memoryTree(base, 'site', machine)
	writeFileSync(join(store, 'shared-a.md'), entry('共享甲', '触发词'), 'utf8')
	const sessionsDir = join(base, 'sessions')
	const outDir = join(base, 'out')
	seedLog(sessionsDir, 'ws', 'unknown', { rawText: '{"type":"whatever"}\n', compressed: false })
	seedLog(sessionsDir, 'ws', 'old-v3', { version: 3, createdAt: Date.now(), events: [], compressed: false })
	seedLog(sessionsDir, 'ws', 'blank', { createdAt: Date.now(), blank: true, compressed: false })
	const { code, stdout, stderr } = runScript([root, '--sessions', sessionsDir, '--out', outDir])
	assert.equal(code, 1, stdout)
	assert.ok(stderr.includes('认得出的会话 0 份（空文件 1 份、认不出首行 1 份、旧格式 1 份、读不了 0 份）'), stderr)
	assert.ok(!existsSync(outDir), '出错的那一次不留半份清单')
})

test('日志目录不在、目录里没有日志：非 0 退出（静默算成「没有任何读取」会把每条都报成很久没读）', (t) => {
	const base = tempRoot(t, 'read-idle-nolog')
	const { root } = memoryTree(base, 'site', machine)
	writeFileSync(join(root, 'memory', 'shared-a.md'), entry('共享甲', '触发词'), 'utf8')
	const missing = runScript([root, '--sessions', join(base, 'nope')])
	assert.equal(missing.code, 1, missing.stdout)
	assert.ok(missing.stderr.includes('找不到会话日志目录'), missing.stderr)
	const empty = join(base, 'empty-sessions')
	mkdirSync(empty)
	const none = runScript([root, '--sessions', empty])
	assert.equal(none.code, 1, none.stdout)
	assert.ok(none.stderr.includes('没有日志'), none.stderr)
})

test('记忆根下扫到 0 条：非 0 退出并指路（扫到 0 条不是「没有闲置」，是「什么都没列」）', (t) => {
	const base = tempRoot(t, 'read-idle-zero')
	const { root } = memoryTree(base, 'site', machine)
	const sessionsDir = join(base, 'sessions')
	seedLog(sessionsDir, 'ws', 'one', { createdAt: Date.now(), events: [], compressed: false })
	const { code, stdout, stderr } = runScript([root, '--sessions', sessionsDir])
	assert.equal(code, 1, stdout)
	assert.ok(stderr.includes('扫到 0 条条目'), stderr)
})

test('不给 --sessions：日志目录跟 $DSH_HOME 走（启动器同一口径），实际用的目录印在摘要里', (t) => {
	const base = tempRoot(t, 'read-idle-home')
	const { root, store } = memoryTree(base, 'site', machine)
	writeFileSync(join(store, 'shared-a.md'), entry('共享甲', '触发词'), 'utf8')
	const dshHome = join(base, 'home-x')
	seedLog(join(dshHome, 'sessions'), 'ws', 'one', {
		createdAt: Date.now(),
		events: [readCall(Date.now() - HOUR, join(store, 'shared-a.md'))],
		compressed: false,
	})
	const { code, stdout, stderr } = runScript([root, '--out', join(base, 'out')], { DSH_HOME: dshHome })
	assert.equal(code, 0, `须退出 0：\n${stdout}\n${stderr}`)
	assert.ok(stdout.includes(`日志：${join(dshHome, 'sessions')}，1 个会话（含子代理）`), stdout)
})
