/**
 * 记忆读取闲置清单的采集与渲染两半。同目录的 memory-read-idle.mjs 是跑它们的薄壳
 * （模块＋薄壳的理由见 checks.mjs 文件头，不重抄）。
 *
 * 为什么有它：条目只增不减时，「哪条很久没人打开过」是清理冗余唯一可用的线索，而它不在条目
 * 文件里——文件时间只记改动，访问时间被注入侧每回合的头读刷平（composeMemory 现读现算）。
 * 它在本机 DSH 会话日志里：Agent 每次 read 打开一个文件，宿主往 <DSH home>/sessions 落一条
 * tool/call（run_code 里的调用落 tool/ptc-dispatch-start）；子代理的读取各有自己的日志、同树存放。
 *
 * 每次运行从日志现算，不另存读取记录：会话日志是这份事实的唯一所有者，再存一份就要再养一套
 * 跨机同步与过期。代价是每次全量扫，耗时随日志线性涨——按需跑的离线命令付得起。
 *
 * 两种读不了分开处置：单个日志读不了（多半正在写）跳过并报数，它只会让个别条目的读取日期偏旧；
 * 日志头版本不认识则整次报错——那是 DSH 换了日志格式，读不懂的日志里可能藏着全部读取，
 * 带着它出清单就是一份假的「很久没读」。
 *
 * 零宿主依赖：只 import 本仓 lib/memory 下的读侧件与 node 标准库，单测可直接 import 本文件。
 */
import process from 'node:process'
import { createReadStream, existsSync, mkdirSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { createZstdDecompress } from 'node:zlib'
import { readEntryHead, scanSegment } from '../lib/memory/assemble.js'
import { CHECK_MEMORY_COMMAND, MACHINES_DIR, SHARED_SEGMENT, assertMachineId, resolveScopeDir } from '../lib/memory/core.js'
import { currentMachineId } from '../lib/memory/host.js'
import { describeError, memoryRootFromArg, resolveRoot } from '../lib/memory-root.js'
import { isNonBlankString } from '../lib/value.js'

/**
 * 认得的会话日志格式版本（日志头 version 字段）。DSH 的日志格式带迁移链（v0→v4），字段挪位时
 * 版本号会动。认头不认文件名里的 v4——名字是人读的，头才是机器读的。
 */
const SESSION_LOG_VERSION = 4

const DAY_MS = 86_400_000

/**
 * 扫描并发度：zlib 解压跑在 libuv 线程池（默认 4 线程）里，逐行解析在主线程。取线程池的两倍，
 * 让一批文件在解压时主线程在解析另一批——串行时每个文件的流建立与解压等待全要主线程干等。
 */
const SCAN_CONCURRENCY = 8

/**
 * 摘要里列出的条数上限。摘要答的是「大概多久没读、最久的是哪几条」，全表在文件里——
 * 全表进对话就是这条命令被 Agent 代跑时的刷屏，而条目数只增不减。
 */
export const SUMMARY_TOP = 10

/** 闲置分布的档界（天，从高到低）：>90／61–90／31–60，末档兜住其余。 */
const IDLE_BUCKETS = [90, 60, 30]

/** 清单文件名（不带日期与扩展名）：落盘名＝它＋运行日期，同一天重跑覆盖。 */
const CSV_BASE_NAME = '记忆读取闲置清单'

/** 清单的列，顺序即 CSV 与摘要两张表的列序（两处共用 cellsOf，不各排一遍）。 */
const COLUMNS = ['闲置天数', '最后读取', '读取次数', '最后改动', '分段', '文件', '标题']

/** 内部错误：日志头不认识。与「这个文件读不了」不同类，不进跳过计数，整次运行报错。 */
class UnsupportedLogError extends Error {}

/** 带名参数名 → 结果对象里的键；值取下一个实参（`--days 3` 形），不带值的写法不收。 */
const NAMED_FLAGS = { '--days': 'days', '--sessions': 'sessions', '--out': 'out' }

function parseArgs(args) {
	const positionals = []
	const named = {}
	for (let index = 0; index < args.length; index += 1) {
		const arg = args[index]
		const key = NAMED_FLAGS[arg]
		if (key !== undefined) {
			const value = args[index + 1]
			if (value === undefined || value.startsWith('--')) throw new Error(`${arg} 后面要跟一个值（实得「${value ?? '没有'}」）`)
			named[key] = value
			index += 1
		} else if (arg.startsWith('--')) {
			// 不认识的参数当场报错：这份清单是给人做删除判断的，被悄悄忽略的参数等于换了一份口径
			throw new Error(`不认识的参数「${arg}」——可用：${Object.keys(NAMED_FLAGS).map((flag) => `${flag} <值>`).join('、')}`)
		} else {
			positionals.push(arg)
		}
	}
	return { positionals, named }
}

/**
 * 会话日志目录的缺省值，规则照抄启动器（@deepseek-ai/dsh-home-paths 的 resolveDshHome）：
 * 非空白的 $DSH_HOME，否则 ~/.dsh，再接 sessions——profile 里会话根配的就是 dshHomePath('sessions')。
 * 那是宿主内部包，裸 node 跑的脚本 import 不到，只能在这里重述这两级；空白环境变量当没设
 * （否则家目录静默变成当前目录）。推错目录的后果是「找不到日志」的报错而不是空清单，
 * 且实际用的目录印在摘要里。
 */
function defaultSessionsDir(env) {
	const home = resolve(isNonBlankString(env.DSH_HOME) ? env.DSH_HOME : join(homedir(), '.dsh'))
	return join(home, 'sessions')
}

/**
 * 取参与否收在参数对象里，理由同 checks.mjs 的 readOptions（薄壳与单测从这里拿「给了什么」）。
 * 位置实参＝记忆根或记忆目录（双形归一与体检脚本同一份）；其余都是带名参数：
 * --days 只列闲置满这么多天的；--sessions 会话日志目录；--out 清单的落盘目录（缺省＝记忆根下的
 * 实施方案/，与修剪记忆时的清单同处）。
 */
export function readOptions(argv = process.argv, env = process.env) {
	const { positionals, named } = parseArgs(argv.slice(2))
	if (named.days !== undefined && !/^\d+$/.test(named.days)) {
		throw new Error(`--days 后面要跟一个非负整数天数，实得「${named.days}」`)
	}
	const memoryRoot = memoryRootFromArg(positionals[0])
	return {
		memoryRoot,
		machine: currentMachineId(),
		sessionsDir: resolve(named.sessions ?? defaultSessionsDir(env)),
		outDir: resolve(named.out ?? join(resolveRoot(memoryRoot).root, '实施方案')),
		days: named.days === undefined ? 0 : Number(named.days),
	}
}

/**
 * 读取路径 → store 内相对键（小写、正斜杠）：共享段条目＝文件名，机器段条目＝machines/<id>/文件名。
 * 取最后一个 /memory/ 之后的部分——store 目录名固定叫 memory（memoryRoot → memory/，见 resolveRoot），
 * 而日志里的路径前缀五花八门：仓搬过家、并行工作树里各有一份副本，按完整路径对会漏掉这些读取。
 * 路径里没有 /memory/ 的（读的是别的文件）返回 null。两侧同折小写：Windows 路径不分大小写。
 */
export function storeKeyOf(filePath) {
	const normalized = filePath.replace(/\\/g, '/').toLowerCase()
	const marker = '/memory/'
	const at = normalized.lastIndexOf(marker)
	return at === -1 ? null : normalized.slice(at + marker.length)
}

/** 一条工具事件里的读取目标：事件是 read 调用才有（arguments 是 JSON 串或对象两种形态都收）。 */
function readPathOf(event) {
	if (event?.data?.name !== 'read') return null
	let args = event.data.arguments
	if (typeof args === 'string') {
		try {
			args = JSON.parse(args)
		} catch {
			return null
		}
	}
	return typeof args?.file_path === 'string' && args.file_path.length > 0 ? args.file_path : null
}

/** 日志首行：会话头。不是会话头、或版本不认识，都是「读不懂这份日志」，整次运行报错。 */
function readHeader(line, file) {
	let header = null
	try {
		header = JSON.parse(line)
	} catch {
		header = null
	}
	if (header?.type !== 'session' || typeof header.version !== 'number') {
		throw new UnsupportedLogError(`日志首行不是会话头，读不懂这份日志：${file}`)
	}
	if (header.version !== SESSION_LOG_VERSION) {
		throw new UnsupportedLogError(`会话日志格式是 v${header.version}，本脚本只认得 v${SESSION_LOG_VERSION}（${file}）——DSH 换了日志格式，先改脚本再信清单`)
	}
	return header
}

/**
 * 扫一份日志，把读取记进 reads（键 → { last, count }）。
 * 返回 { header, error }：header＝会话头（空文件为 null，不计入会话数）；error＝这份日志读不了的原因
 * （多半是正在写）。读不了时出错前已记下的读取照算——那是流里连续的前缀，不是猜的。
 * 流式解压＋逐行读：日志解开后单个可到几百 MB，整份转成一个字符串会撞 V8 的字符串长度上限，
 * 而逐行只留「像读取事件」的那几行去解析。
 */
async function scanLog(file, reads) {
	const compressed = file.endsWith('.zstd')
	if (compressed && typeof createZstdDecompress !== 'function') {
		throw new Error(`读 ${file} 要内置 zstd 解压（Node ≥ 22.15），当前 Node ${process.version}`)
	}
	const raw = createReadStream(file)
	const lines = createInterface({ input: compressed ? raw.pipe(createZstdDecompress()) : raw, crlfDelay: Infinity })
	let header = null
	try {
		for await (const line of lines) {
			if (header === null) {
				header = readHeader(line, file)
				continue
			}
			// 先按行首前缀粗筛再解析：日志里绝大部分行是模型消息与工具结果，逐行 JSON.parse 一遍
			// 就是把二十秒的活拖成几分钟
			if (!line.startsWith('{"type":"tool/call"') && !line.startsWith('{"type":"tool/ptc-dispatch-start"')) continue
			if (!line.includes('"name":"read"')) continue
			let event
			try {
				event = JSON.parse(line)
			} catch {
				continue // 解不开的那一行是撕裂尾部（流在它后面才报错），这次读不了由下面的 catch 记账
			}
			const path = readPathOf(event)
			const key = path === null ? null : storeKeyOf(path)
			if (key === null || typeof event.time !== 'number') continue
			const read = reads.get(key)
			if (read === undefined) reads.set(key, { last: event.time, count: 1 })
			else {
				read.last = Math.max(read.last, event.time)
				read.count += 1
			}
		}
	} catch (error) {
		if (error instanceof UnsupportedLogError) throw error
		return { header: null, error: describeError(error) }
	} finally {
		lines.close()
		raw.destroy()
	}
	return { header, error: undefined }
}

/** 会话日志文件：目录下递归找 *.jsonl 与 *.jsonl.zstd（会话根按「工作区目录／会话目录」分层落盘）。 */
function listLogFiles(sessionsDir) {
	return readdirSync(sessionsDir, { recursive: true })
		.map((relative) => join(sessionsDir, relative))
		.filter((file) => (file.endsWith('.jsonl') || file.endsWith('.jsonl.zstd')) && statSync(file).isFile())
}

/**
 * 并发扫全部日志，结果按文件序回收（顺序稳定，报出来的跳过清单两次跑同序）。
 * reads 是各 worker 共享的 Map：写入只发生在主线程的逐行解析里，不需要加锁。
 * 一份日志读不懂（日志头版本不认识）即中止：其余 worker 手上那份扫完就收工，不让一次
 * 注定报错的运行把剩下的日志也扫完才退出。
 */
async function scanAll(files, reads) {
	const outcomes = new Array(files.length)
	let next = 0
	let aborted = false
	const worker = async () => {
		while (!aborted && next < files.length) {
			const index = next
			next += 1
			outcomes[index] = { file: files[index], ...(await scanLog(files[index], reads)) }
		}
	}
	try {
		await Promise.all(Array.from({ length: Math.min(SCAN_CONCURRENCY, files.length) }, worker))
	} catch (error) {
		aborted = true
		throw error
	}
	return outcomes
}

/**
 * 采集：扫全部会话日志，收每条目的最后一次读取时间与次数。
 * 目录不在、目录里没有日志都当场抛：前者多半是 --sessions 没指对或 DSH_HOME 没设。
 * 两者若静默算成「没有任何读取」，清单会把每一条都报成很久没读。
 */
export async function collectReads(sessionsDir) {
	if (!existsSync(sessionsDir)) {
		throw new Error(`找不到会话日志目录：${sessionsDir}（会话根不在缺省位置时用 --sessions 指定）`)
	}
	const files = listLogFiles(sessionsDir)
	if (files.length === 0) {
		throw new Error(`会话日志目录里没有日志（*.jsonl / *.jsonl.zstd）：${sessionsDir}`)
	}
	const reads = new Map()
	const skipped = []
	let sessions = 0
	let oldest = null
	for (const { file, header, error } of await scanAll(files, reads)) {
		if (error !== undefined) skipped.push({ file, error })
		if (header === null) continue
		sessions += 1
		if (typeof header.createdAt === 'number') oldest = oldest === null ? header.createdAt : Math.min(oldest, header.createdAt)
	}
	return { reads, sessions, oldest, skipped }
}

/**
 * 列出参与统计的条目：共享段＋本机段，与注入块装的是同一批（对机段不列——那台机的条目归那台机清）。
 * 「哪些 .md 算条目」问 scanSegment 那一份判据。frontmatter 不合规的条目照列（标题留空）：
 * 它进不了索引所以没人读得到，闲置是它的常态——修它归体检，这里只如实列出。
 * 读不动的条目由 unreadable 带出去在摘要里报数：静默少列一条，读者不会知道清单不全。
 * 扫到 0 条当场抛：那不是「没有闲置」，是「什么都没列」（记忆根给错时的形态）。
 */
export function listScopeEntries(root, machine) {
	assertMachineId(machine)
	const unreadable = []
	const entries = []
	const collect = (segment, dir) => {
		if (!existsSync(dir)) return
		const scan = scanSegment(dir, {
			read: readEntryHead,
			report: (issue, path, detail) => {
				if (issue === 'read-error') unreadable.push(`${path}（${detail}）`)
			},
		})
		if (scan === null) throw new Error(`段目录读不动：${dir}`)
		for (const entry of scan.entries) {
			const path = join(dir, entry.name)
			entries.push({
				key: (segment === SHARED_SEGMENT ? entry.name : `${MACHINES_DIR}/${machine}/${entry.name}`).toLowerCase(),
				segment,
				name: entry.name,
				path,
				title: entry.parsed.ok ? entry.parsed.frontmatter.title : '',
				mtimeMs: statSync(path).mtimeMs,
			})
		}
	}
	collect(SHARED_SEGMENT, root.store)
	collect(machine, resolveScopeDir(root, machine))
	if (entries.length === 0) {
		throw new Error(
			`记忆根下扫到 0 条条目：${root.store} 顶层与 machines/${machine}/ 都没有 kebab 名的 .md——扫到 0 条不是「没有闲置」，是「什么都没列」。第一个实参指向真正在用的记忆根，或先跑 ${CHECK_MEMORY_COMMAND}`,
		)
	}
	return { entries, unreadable }
}

/**
 * 每条目一行：闲置天数＝现在 − max(最后读取, 最后改动)，向下取整到天；从未被读过按改动时间起算
 * （刚写好的条目没人读过是常态，不是闲置）。
 * 排序＝闲置天数降序 → 改动时间早者先 → 名字序，后两档给同天数的人一个稳定先后（同一份语料两次跑同一序）。
 * 负数（改动时间在未来：时钟不对）截到 0——闲置不可能是负的。
 */
export function computeRows(entries, reads, now) {
	return entries
		.map((entry) => {
			const read = reads.get(entry.key)
			const lastRead = read === undefined ? null : read.last
			const idleDays = Math.max(0, Math.floor((now - Math.max(lastRead ?? 0, entry.mtimeMs)) / DAY_MS))
			return { ...entry, lastRead, readCount: read === undefined ? 0 : read.count, idleDays }
		})
		.sort((a, b) => b.idleDays - a.idleDays || a.mtimeMs - b.mtimeMs || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
}

const pad = (number) => String(number).padStart(2, '0')

/** 日期与时间按本机时区给人看（日志里的 time 是 UTC 毫秒）。 */
function formatDate(ms) {
	const date = new Date(ms)
	return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

function formatTime(ms) {
	const date = new Date(ms)
	return `${formatDate(ms)} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

/** 一行的单元格（CSV 与摘要两张表共用，列序同 COLUMNS）。 */
const cellsOf = (row) => [
	String(row.idleDays),
	row.lastRead === null ? '从未读取' : formatTime(row.lastRead),
	String(row.readCount),
	formatTime(row.mtimeMs),
	row.segment === SHARED_SEGMENT ? '共享' : '本机',
	row.name,
	row.title,
]

/** RFC 4180 的一格：含逗号、引号、换行的加引号，引号写两遍。标题里的逗号与引号是常态。 */
function csvCell(value) {
	const text = String(value)
	return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text
}

/**
 * 清单正文：UTF-8 BOM 开头（Excel 靠它认出 UTF-8，否则中文按本地码页解成乱码），
 * 行尾 CRLF（表格软件的通行形态）。表头之外一行一条，顺序同摘要表。
 */
export function renderCsv(rows) {
	const lines = [COLUMNS, ...rows.map(cellsOf)]
	return `\uFEFF${lines.map((cells) => cells.map(csvCell).join(',')).join('\r\n')}\r\n`
}

/** 闲置分布一句：档界由 IDLE_BUCKETS 插值，末档兜住其余；从未读取单列在括号里（它跨各档）。 */
function renderDistribution(rows) {
	const lowest = IDLE_BUCKETS[IDLE_BUCKETS.length - 1]
	const parts = IDLE_BUCKETS.map((edge, index) => {
		const upper = index === 0 ? Infinity : IDLE_BUCKETS[index - 1]
		const count = rows.filter((row) => row.idleDays > edge && row.idleDays <= upper).length
		return `${index === 0 ? `>${edge}` : `${edge + 1}–${upper}`} 天 ${count} 条`
	})
	const rest = rows.filter((row) => row.idleDays <= lowest).length
	const never = rows.filter((row) => row.lastRead === null).length
	return [...parts, `≤${lowest} 天 ${rest} 条（其中从未读取 ${never} 条）`].join(' ｜ ')
}

/**
 * 摘要（对话里唯一出现的文本）：范围与数据来源一行、分布一行、最久没读的前几条、异常与清单路径。
 * 数据来源那行把日志目录与最早会话印出来——「从未读取」只有在知道日志覆盖多长时间之后才读得懂。
 */
export function renderSummary({ listed, all, machine, sessionsDir, log, unreadable, csvPath, seconds, days }) {
	const out = []
	const push = (line = '') => out.push(line)
	const shared = all.filter((row) => row.segment === SHARED_SEGMENT).length
	push('记忆读取闲置清单')
	push(
		`范围：共享段 ${shared} 条＋本机段 ${all.length - shared} 条（${machine}）｜日志：${sessionsDir}，${log.sessions} 个会话（含子代理）${log.oldest === null ? '' : `，最早 ${formatDate(log.oldest)}`}｜耗时 ${seconds} 秒`,
	)
	push(`闲置分布（共 ${all.length} 条）：${renderDistribution(all)}`)
	if (days > 0) push(`筛选：只列闲置 ≥ ${days} 天的条目（${listed.length}/${all.length} 条）`)
	const top = listed.slice(0, SUMMARY_TOP)
	if (top.length === 0) push('没有符合条件的条目。')
	else {
		push(`最久没读的前 ${top.length} 条：`)
		push(COLUMNS.join('\t'))
		for (const row of top) push(cellsOf(row).join('\t'))
	}
	if (log.skipped.length > 0) push(`⚠ 跳过 ${log.skipped.length} 个读不了的日志（多半正在写），例：${log.skipped[0].error}`)
	if (unreadable.length > 0) push(`⚠ ${unreadable.length} 条读不动的条目未列入——跑 ${CHECK_MEMORY_COMMAND} 定位`)
	push(`完整清单：${csvPath}`)
	return out.join('\n')
}

/**
 * 跑一遍：列条目 → 扫日志 → 算行 → 写清单 → 出摘要。
 * 先列条目再扫日志：记忆根给错时（扫到 0 条）不必白等一次全量扫描。
 * 清单在一切算完之后才写：出错的那一次不留半份文件。
 */
export async function run(options, { now = Date.now() } = {}) {
	const started = Date.now()
	const root = resolveRoot(options.memoryRoot)
	const { entries, unreadable } = listScopeEntries(root, options.machine)
	const reads = await collectReads(options.sessionsDir)
	const all = computeRows(entries, reads.reads, now)
	const listed = options.days > 0 ? all.filter((row) => row.idleDays >= options.days) : all
	mkdirSync(options.outDir, { recursive: true })
	const csvPath = join(options.outDir, `${CSV_BASE_NAME}-${formatDate(now)}.csv`)
	writeFileSync(csvPath, renderCsv(listed))
	const summary = renderSummary({
		listed,
		all,
		machine: options.machine,
		sessionsDir: options.sessionsDir,
		log: reads,
		unreadable,
		csvPath,
		seconds: ((Date.now() - started) / 1000).toFixed(1),
		days: options.days,
	})
	return { summary, csvPath, listed, all }
}
