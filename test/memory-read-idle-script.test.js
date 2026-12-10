/**
 * memory-read-idle.mjs 与 read-idle.mjs 的单测：纯函数直测，脚本走子进程跑真的。
 *
 * 钉四件事——口径（哪些读取算数、怎么对上条目、闲置怎么算、对机段不列）；产物形态（清单带 BOM、
 * 行尾 CRLF、标题里的逗号引号转义；摘要只列前几条）；假绿的死法都必须非 0 退出且不出清单
 * （日志版本不认识、日志目录不在、记忆根扫到 0 条、参数不认识）；读不了的日志跳过并报数。
 * 语料在临时目录里现造：会话日志按 DSH 的落盘形态现压（zstd 帧），仓库外的真实日志不进测试。
 *
 * 夹具的时间一律取「整数天＋半天」：闲置天数按整天向下取整，离整天半天以上的夹具不随
 * 用例从铺现场到脚本跑起来的那几秒漂。压缩帧那几条用例要 Node ≥ 22.15 的内置 zstd，老版本跳过。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, utimesSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { zstdCompressSync } from 'node:zlib'
import { SHARED_SEGMENT } from '../lib/memory/core.js'
import { currentMachineId } from '../lib/memory/host.js'
import { SUMMARY_TOP, computeRows, readOptions, renderCsv, storeKeyOf } from '../scripts/read-idle.mjs'
import { entry, memoryTree, tempRoot, SCRIPTS_DIR } from './helpers.js'

const scriptPath = join(SCRIPTS_DIR, 'memory-read-idle.mjs')
const machine = currentMachineId()
const DAY = 86_400_000
const HALF = DAY / 2
const HOUR = 3_600_000
const zstdSkip = typeof zstdCompressSync === 'function' ? false : '要 Node ≥ 22.15 的内置 zstd 才能现压会话日志'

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

/**
 * 铺一个记忆库：共享段两条、本机段两条、对机段一条。改动时间刻意与读取时间错开，
 * 让「从最后读取与最后改动里取晚的」判得出来。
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

const logText = (id, createdAt, events, version) =>
	[
		JSON.stringify({ type: 'session', version, id: `session-${id}`, createdAt, cwd: 'D:\\code', isSeeded: false, delegationDepth: 0, agentPreset: 'standard' }),
		...events,
	].join('\n') + '\n'

/** 铺一份会话日志：首行会话头＋事件行，按 DSH 的落盘形态压成 zstd 帧；blank 铺一个空文件。 */
function seedLog(sessionsDir, workspace, id, { version = 4, createdAt, events = [], compressed = true, blank = false }) {
	const dir = join(sessionsDir, workspace, `session-${id}`)
	mkdirSync(dir, { recursive: true })
	const name = compressed ? 'session.v4.jsonl.zstd' : 'session.v4.jsonl'
	if (blank) return writeFileSync(join(dir, name), '')
	const text = logText(id, createdAt, events, version)
	writeFileSync(join(dir, name), compressed ? zstdCompressSync(Buffer.from(text, 'utf8')) : text)
}

/** 本机段再铺 N 条从未被读过的条目，闲置天数各相差一天（第 k 条闲置 k 天）。 */
function seedBulk(store, now, count) {
	const dir = join(store, 'machines', machine)
	for (let k = 1; k <= count; k += 1) {
		const path = join(dir, `bulk-${pad(k)}.md`)
		writeFileSync(path, entry(`批量条目${k}`, '触发词'), 'utf8')
		utimesSync(path, new Date(now - k * DAY - HALF), new Date(now - k * DAY - HALF))
	}
}

/** 极简 CSV 行解析（只认本脚本写出的形态：带引号的格子里引号写两遍，格子内没有换行）。 */
function parseCsvLine(line) {
	const cells = []
	let cell = ''
	let quoted = false
	for (let index = 0; index < line.length; index += 1) {
		const char = line[index]
		if (quoted) {
			if (char === '"' && line[index + 1] === '"') {
				cell += '"'
				index += 1
			} else if (char === '"') quoted = false
			else cell += char
		} else if (char === '"') quoted = true
		else if (char === ',') {
			cells.push(cell)
			cell = ''
		} else cell += char
	}
	cells.push(cell)
	return cells
}

/** 读清单：剥 BOM、按 CRLF 切行，返回逐行的单元格。 */
function readCsv(path) {
	const text = readFileSync(path, 'utf8')
	assert.ok(text.startsWith('\uFEFF'), '清单须带 UTF-8 BOM（Excel 靠它认出 UTF-8，否则中文按本地码页解成乱码）')
	assert.ok(text.endsWith('\r\n'), '清单行尾须是 CRLF')
	return text.slice(1).split('\r\n').slice(0, -1).map(parseCsvLine)
}

test('storeKeyOf：取最后一个 /memory/ 之后的相对键，大小写与斜杠归一；不是记忆路径的返回 null', () => {
	assert.equal(storeKeyOf('D:\\code\\memory\\shared-a.md'), 'shared-a.md')
	assert.equal(storeKeyOf('D:/code/memory/Machines/Home/Own-A.md'), 'machines/home/own-a.md', '路径两侧同折小写')
	assert.equal(storeKeyOf('C:/Users/x/AppData/Local/Temp/ad-wt/w5/memory/machines/home/own-a.md'), 'machines/home/own-a.md', '工作树副本按 store 内相对键与现仓根对成同一条')
	assert.equal(storeKeyOf('D:/code/memory'), null, '目录本身不是读取目标')
	assert.equal(storeKeyOf('D:/elsewhere/notes.md'), null, '记忆库之外的文件')
})

test('computeRows：闲置从最后读取与最后改动里取晚的起算，从未读过按改动时间；按闲置天数降序，未来的改动时间截到 0', () => {
	const now = 100 * DAY
	const own = (key, mtimeMs) => ({ key, name: key, segment: SHARED_SEGMENT, mtimeMs })
	const rows = computeRows(
		[own('a.md', now - 20 * DAY), own('b.md', now - 2 * DAY), own('c.md', now - 7 * DAY), own('d.md', now + DAY)],
		new Map([
			['a.md', { last: now - 3 * DAY, count: 2 }],
			['b.md', { last: now - 30 * DAY, count: 1 }],
		]),
		now,
	)
	// a：3 天前读过、比 20 天前的改动晚 → 3；b：30 天前读过但 2 天前改过 → 2；c：从未读 → 7；d：改动时间在未来 → 0
	assert.deepEqual(
		rows.map((row) => [row.name, row.idleDays, row.readCount]),
		[
			['c.md', 7, 0],
			['a.md', 3, 2],
			['b.md', 2, 1],
			['d.md', 0, 0],
		],
	)
	assert.equal(rows[0].lastRead, null)
	assert.equal(rows[1].lastRead, now - 3 * DAY)
})

test('renderCsv：带 UTF-8 BOM、行尾 CRLF，含逗号引号的格子加引号且引号写两遍', () => {
	const csv = renderCsv([{ idleDays: 3, lastRead: null, readCount: 0, mtimeMs: new Date(2026, 0, 2, 3, 4).getTime(), segment: SHARED_SEGMENT, name: 'a.md', title: '甲, 带"引号"' }])
	assert.equal(csv, '\uFEFF闲置天数,最后读取,读取次数,最后改动,分段,文件,标题\r\n3,从未读取,0,2026-01-02 03:04,共享,a.md,"甲, 带""引号"""\r\n')
})

test('readOptions：记忆根双形与体检同口径，日志目录跟 DSH_HOME，输出目录缺省落记忆根下的 实施方案/', () => {
	// 只解析参数不碰盘，取一个不存在的绝对路径当基座即可（盘符相对路径会被 resolve 按「该盘当前目录」展开）
	const base = join(tmpdir(), 'read-idle-opt')
	const options = readOptions(['node', 'x', join(base, 'site', 'memory'), '--days', '5'], { DSH_HOME: join(base, 'home-x') })
	assert.equal(options.memoryRoot, join(base, 'site'), '给记忆目录时根取其父目录')
	assert.equal(options.machine, machine, '机器身份取主机名归一化，与注入侧同一份')
	assert.equal(options.sessionsDir, join(base, 'home-x', 'sessions'))
	assert.equal(options.outDir, join(base, 'site', '实施方案'))
	assert.equal(options.days, 5)
	// 空白的 DSH_HOME 当没设（启动器同一口径）：家目录落到 ~/.dsh，而不是把空白 resolve 成当前目录
	assert.equal(readOptions(['node', 'x'], { DSH_HOME: '   ' }).sessionsDir, join(homedir(), '.dsh', 'sessions'))
	assert.throws(() => readOptions(['node', 'x', '--days', 'abc']), /非负整数/)
	assert.throws(() => readOptions(['node', 'x', '--days']), /后面要跟一个值/)
	// 不认识的参数当场报错：被悄悄忽略的参数等于换了一份口径
	assert.throws(() => readOptions(['node', 'x', '--nope', '1']), /不认识的参数「--nope」/)
})

test('口径与产物：read 直接调与 run_code 内调都算、按 store 内相对键对条目、对机段不列；清单可直开、读不了的日志报数', { skip: zstdSkip }, (t) => {
	const now = Date.now()
	const base = tempRoot(t, 'read-idle-site')
	const { root, store } = seedSite(base, 'site', now)
	const sessionsDir = join(base, 'sessions')
	const outDir = join(base, 'out')
	seedLog(sessionsDir, 'ws-a', 'one', {
		createdAt: now - 50 * DAY,
		events: [
			readCall(now - 10 * DAY - HALF, join(store, 'shared-a.md')),
			readCall(now - 10 * DAY - HALF, `C:/Users/x/AppData/Local/Temp/ad-wt/w5/memory/machines/${machine}/own-a.md`),
			readInRunCode(now - 3 * DAY - HALF, join(store, 'machines', machine, 'own-a.md')),
			// 下面四种都不计入：grep 带出的行、对机段的条目、已改名的旧条目、记忆库之外的文件
			otherCall(now - HOUR, 'grep', join(store, 'shared-a.md')),
			readCall(now - HOUR, join(store, 'machines', 'other', 'other-a.md')),
			readCall(now - HOUR, join(store, 'machines', machine, 'renamed-old.md')),
			readCall(now - HOUR, 'D:/elsewhere/notes.md'),
		],
	})
	// 未压缩的落盘形态（compression: none）照样读
	seedLog(sessionsDir, 'ws-b', 'two', { createdAt: now - 8 * DAY, events: [readCall(now - 4 * DAY - HALF, join(store, 'shared-a.md'))], compressed: false })
	// 空的未压缩日志：没有会话头，既不算会话也不算读不了
	seedLog(sessionsDir, 'ws-b', 'blank', { createdAt: now, blank: true, compressed: false })
	// 写了一半的 zstd 帧：跳过并报数
	const tornDir = join(sessionsDir, 'ws-c', 'session-torn')
	mkdirSync(tornDir, { recursive: true })
	const whole = zstdCompressSync(Buffer.from(logText('torn', now, []), 'utf8'))
	writeFileSync(join(tornDir, 'session.v4.jsonl.zstd'), whole.subarray(0, Math.floor(whole.length / 2)))

	const { code, stdout, stderr } = runScript([root, '--sessions', sessionsDir, '--out', outDir])
	assert.equal(code, 0, `合规现场须退出 0：\n${stdout}\n${stderr}`)
	const csvPath = join(outDir, `记忆读取闲置清单-${ymd(new Date())}.csv`)
	assert.ok(existsSync(csvPath), `清单须按「名字-日期.csv」落在输出目录：${stderr}`)
	const [header, ...rows] = readCsv(csvPath)
	assert.deepEqual(header, ['闲置天数', '最后读取', '读取次数', '最后改动', '分段', '文件', '标题'])
	// own-a：工作树副本路径＋run_code 内调共 2 次，最后一次 3 天半前，改动在 40 天半前 → 闲置 3
	// shared-a：两次读取，最后一次 4 天半前，改动在 20 天半前 → 闲置 4；两条从未读过的按改动时间
	assert.deepEqual(
		rows.map((row) => [row[0], row[1], row[2], row[4], row[5]]),
		[
			['5', '从未读取', '0', '本机', 'own-never.md'],
			['4', stamp(now - 4 * DAY - HALF), '2', '共享', 'shared-a.md'],
			['3', stamp(now - 3 * DAY - HALF), '2', '本机', 'own-a.md'],
			['2', '从未读取', '0', '共享', 'shared-never.md'],
		],
	)
	assert.equal(rows[1][6], '共享甲, 带"引号"', '标题原样还原（CSV 里的转义在读取时解回）')
	assert.ok(!stdout.includes('other-a.md'), `对机段的条目不列：\n${stdout}`)
	assert.ok(stdout.includes(`范围：共享段 2 条＋本机段 2 条（${machine}）`), stdout)
	assert.ok(stdout.includes(`日志：${sessionsDir}，2 个会话（含子代理），最早 ${ymd(new Date(now - 50 * DAY))}`), `日志目录与最早会话要印出来：\n${stdout}`)
	assert.ok(
		stdout.includes('闲置分布（共 4 条）：>90 天 0 条 ｜ 61–90 天 0 条 ｜ 31–60 天 0 条 ｜ ≤30 天 4 条（其中从未读取 2 条）'),
		`档界要写成 61–90／31–60（上下档界各取一个数）：\n${stdout}`,
	)
	assert.ok(stdout.includes('⚠ 跳过 1 个读不了的日志'), `读不了的日志要报数：\n${stdout}`)
	assert.ok(stdout.includes(`完整清单：${csvPath}`), stdout)
})

test('摘要只列最久没读的前 N 条、全表在文件里；--days 只留闲置满 N 天的并写明筛掉多少', (t) => {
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
	const csvPath = join(outDir, `记忆读取闲置清单-${ymd(new Date())}.csv`)
	assert.equal(readCsv(csvPath).length - 1, 12, '全表 12 条进文件，摘要只列前 10 条')

	const filtered = runScript([root, '--sessions', sessionsDir, '--out', outDir, '--days', '6'])
	assert.equal(filtered.code, 0, `--days 须退出 0：\n${filtered.stdout}\n${filtered.stderr}`)
	assert.ok(filtered.stdout.includes('筛选：只列闲置 ≥ 6 天的条目（7/12 条）'), filtered.stdout)
	assert.deepEqual(
		readCsv(csvPath).slice(1).map((row) => Number(row[0])),
		[12, 11, 10, 9, 8, 7, 6],
		'同一天重跑覆盖同名清单，只留闲置满 6 天的',
	)
})

test('日志格式不认识：非 0 退出、报出是哪个版本哪个文件，且不出清单', (t) => {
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
	assert.ok(stderr.includes('v99') && stderr.includes('只认得 v4'), `要报出实际版本与本脚本认得的版本：\n${stderr}`)
	assert.ok(stderr.includes('session-future'), `要点名是哪个文件：\n${stderr}`)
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
