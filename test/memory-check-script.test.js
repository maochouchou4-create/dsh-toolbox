/**
 * checks.mjs 与 check-memory-index.mjs 的单测：子进程跑真实脚本。
 *
 * 钉三件事——自报名单与检查项数组是同一份（报告里出现的每个 id 都在名单里）；判红得真判
 * （记忆根打错、本机段目录缺席这类「扫不到东西」的形态必须以 1 退出，不得印「全部达标」）；
 * 每类常见病灶各有一条触发语料。造多少条、多长 padding 一律由 core.js 的常量算出，不在测试里
 * 写死第二个数值。语料跑在临时目录上，仓库外的真实语料不该被测试改写。
 */
import { before, test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { hostname } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { BLOCK_CHAR_BUDGET, INDEX_CHAR_BUDGET, INDEX_LINE_CHAR_BUDGET, SHARED_SEGMENT, resolveScopeDir } from '../lib/memory/core.js'
import { currentMachineId } from '../lib/memory/host.js'
import { resolveRoot } from '../lib/memory-root.js'
import { deriveIndexLine } from '../lib/memory/frontmatter.js'
import { CHECKS, ENTRY_CHARS_RED } from '../scripts/checks.mjs'
import { SCRIPTS_DIR, tempRoot } from './helpers.js'

const scriptPath = join(SCRIPTS_DIR, 'check-memory-index.mjs')
const CHECK_IDS = CHECKS.map((check) => check.id)

let base

before((t) => {
	base = tempRoot(t, 'memory-check')
})

/** 起子进程跑脚本。脚本是「模块 + 薄壳」两层，被直接运行就跑薄壳。 */
function runScript(args) {
	const result = spawnSync(process.execPath, [scriptPath, ...args], { encoding: 'utf8' })
	assert.equal(result.error, undefined, `脚本起不来：${result.error?.message ?? ''}`)
	return { code: result.status, stdout: result.stdout }
}

/** 段目录：段值 → 目录的路由问 core.js 同一份（脚本装配时也问它），不在测试里手拼第二份路径认知。 */
const segmentDir = (memoryRoot, segment) => resolveScopeDir(resolveRoot(memoryRoot), segment)

/**
 * 在临时根里铺一段条目（shared 铺 store 顶层共享段，其余铺 machines/<机器id>/）。
 * lines 走派生行再拆回三键：行预算与块定档的换算用的是注入侧同一份派生逻辑。
 */
function seedSegment(memoryRoot, segment, lines) {
	const dir = segmentDir(memoryRoot, segment)
	mkdirSync(dir, { recursive: true })
	lines.forEach((line, index) => {
		const file = `topic-${index}.md`
		const [, title, , description] = /^- \[(.+)\]\((.+)\) — (.*)$/.exec(line)
		writeFileSync(join(dir, file), `---\ntitle: ${title}\ndescription: ${description}\ntype: project\n---\n\n正文。\n`, 'utf8')
	})
	return dir
}

/** 铺一条内容原样给定的条目：给「派生行凑不出来」的判定用（如不合规 frontmatter）。 */
function seedRaw(memoryRoot, segment, file, content) {
	const dir = segmentDir(memoryRoot, segment)
	mkdirSync(dir, { recursive: true })
	writeFileSync(join(dir, file), content, 'utf8')
	return dir
}

/** 自报名单里逐项打印的 id（两空格缩进＋制表符分隔）。 */
const reportIds = (stdout) =>
	stdout
		.split('\n')
		.filter((line) => line.startsWith('  ') && line.includes('\t'))
		.map((line) => line.trim().split('\t')[0])
/** 待收敛病灶行前缀带的检查项 id。 */
const violationIds = (stdout) => [...stdout.matchAll(/^ {2}· \[([a-z0-9-]+)\]/gm)].map((match) => match[1])

/** 造 N 条各自都在单行预算内的长派生行：padding 按每个 index 现算，不按第 0 条定死。 */
const longLineOf = (index) => {
	const prefix = deriveIndexLine({ title: `条目${index}`, description: '', file: `topic-${index}.md` }).length
	return deriveIndexLine({ title: `条目${index}`, description: '词'.repeat(INDEX_LINE_CHAR_BUDGET - prefix), file: `topic-${index}.md` })
}

test('合规语料：退出 0，自报名单与检查项数组逐项对得上（清单即数组本身，不是另写的文案）', () => {
	const root = join(base, 'compliant')
	mkdirSync(root, { recursive: true })
	seedSegment(root, SHARED_SEGMENT, [deriveIndexLine({ title: '共享条目', description: '触发词／召回词', file: 'shared-topic.md' })])
	seedSegment(root, 'home', [deriveIndexLine({ title: '本机条目', description: '触发词／召回词', file: 'machine-topic.md' })])
	const { code, stdout } = runScript([root, 'home'])
	assert.equal(code, 0, `合规语料须退出 0：\n${stdout}`)
	assert.ok(stdout.includes('全部达标'), stdout)
	assert.deepEqual([...new Set(reportIds(stdout))].sort(), [...CHECK_IDS].sort(), '自报名单必须与检查项数组逐项对得上')
	// 「全部达标」那句的总数来自数组：改检查项不必改它，仓里不存在第二份手抄清单
	assert.ok(stdout.includes(`${CHECKS.length} 项检查全过`), `「全部达标」须由检查项数组算总数：\n${stdout}`)
})

test('超预算语料：退出 1，报告里出现的每个检查项都在自报名单里（要造多少条由定档算出来）', () => {
	const root = join(base, 'over-budget')
	mkdirSync(root, { recursive: true })
	// padding 按单行预算减去**该条**的前缀算出，条目各自都恰好落在行预算内：这条用例钉的
	// 才是整块定档与段内字符预算那两项。定档一改条数跟着变，用例钉的仍是「超了就判红」。
	// 造语料要按**段数**算而不是按整块算：逐段预算在运行期先截一段（单段至多
	// INDEX_CHAR_BUDGET 字符），一段顶到头也只够到一段的量级，顶不过整块
	// 那条线——两段各顶到头才顶得过去。条数按每段能把段内字符预算吃满来取
	const perSegment = Math.ceil(INDEX_CHAR_BUDGET / (longLineOf(0).length + 1)) + 1
	const lines = Array.from({ length: perSegment }, (_, index) => longLineOf(index))
	seedSegment(root, SHARED_SEGMENT, lines)
	seedSegment(root, 'home', lines.map((line, index) => longLineOf(index + perSegment)))
	const { code, stdout } = runScript([root, 'home'])
	assert.equal(code, 1, `超预算语料须以 1 退出：\n${stdout}`)
	assert.ok(stdout.includes('项待收敛：'), stdout)
	const listed = reportIds(stdout)
	assert.ok(violationIds(stdout).length > 0, `以 1 退出却没列病灶：\n${stdout}`)
	for (const id of violationIds(stdout)) {
		assert.ok(listed.includes(id), `报告里出现检查项 ${id}，自报名单却没有——两者必须是同一份`)
	}
	assert.ok(violationIds(stdout).includes('block-chars'), `顶过整块定档却没报整块超线：\n${stdout}`)
	assert.ok(!violationIds(stdout).includes('entry-index-line'), `这批条目各自都在单行预算内，不该顺手把单行那项也报了：\n${stdout}`)
	assert.ok(stdout.includes(`超 ${BLOCK_CHAR_BUDGET} 整块定档`), stdout)
})

test('条目 frontmatter 不合规：只由那一项判红（第四键是最贴近真语料的形态）', () => {
	const root = join(base, 'bad-frontmatter')
	mkdirSync(root, { recursive: true })
	seedSegment(root, SHARED_SEGMENT, [])
	seedRaw(root, 'home', 'ok.md', `---\ntitle: 正常条目\ndescription: 触发词\ntype: project\n---\n\n正文。\n`)
	// 第四键：三键契约之外的键没有消费者，历史上正是 name:/metadata: 那样的死字段
	seedRaw(root, 'home', 'dead-key.md', `---\ntitle: 带死字段的条目\ndescription: 触发词\nname: dead-key\n---\n\n正文。\n`)
	const { code, stdout } = runScript([root, 'home'])
	assert.equal(code, 1, `不合规 frontmatter 须以 1 退出：\n${stdout}`)
	assert.ok(violationIds(stdout).includes('entry-frontmatter'), `须报 entry-frontmatter：\n${stdout}`)
	assert.ok(stdout.includes('dead-key.md'), stdout)
})

test('段内 title 重名：只由那一项判红，且跨段同名不算（撞名的成因是合流，脚本得能看见）', () => {
	const root = join(base, 'title-dup')
	mkdirSync(root, { recursive: true })
	// 同段两条共用一个 title：文件名各不相同（派生行以 title 为准），注入块里那两行照样分不出谁是谁
	seedSegment(root, 'home', [
		deriveIndexLine({ title: '同题条目', description: '触发词甲', file: 'a.md' }),
		deriveIndexLine({ title: '同题条目', description: '触发词乙', file: 'b.md' }),
		deriveIndexLine({ title: '独题条目', description: '触发词丙', file: 'c.md' }),
	])
	// 共享段也放一条同名：两段各一行都看得清，跨段不构成不可区分
	seedSegment(root, SHARED_SEGMENT, [deriveIndexLine({ title: '同题条目', description: '共享段触发词', file: 'h.md' })])
	const { code, stdout } = runScript([root, 'home'])
	assert.equal(code, 1, `段内重名须以 1 退出：\n${stdout}`)
	// 按 id 断言：证明的是「只有这一项判红」——采集是单路（逐段清点那一遍），同一语料
	// 只报一次，故这里直接比数组
	assert.deepEqual(violationIds(stdout), ['segment-title-dup'], `只该由这一项判红：\n${stdout}`)
	assert.ok(stdout.includes('同题条目') && stdout.includes('topic-0.md') && stdout.includes('topic-1.md'), stdout)
	// 处置指向宿主 edit 而不是 rm：报出来的两条是各自带正文的现存条目，照着删丢的是内容
	assert.ok(stdout.includes('用宿主 edit 改其中一条的 title 行'), stdout)
	assert.ok(stdout.includes('不要 rm'), stdout)
	assert.ok(!stdout.includes('独题条目'), `未撞名的条目不牵进来：\n${stdout}`)
})

test('单文件红线超线：只由那一项判红（整文件量，frontmatter 一起算）', () => {
	const root = join(base, 'entry-size')
	mkdirSync(root, { recursive: true })
	seedSegment(root, SHARED_SEGMENT, [])
	seedSegment(root, 'home', [deriveIndexLine({ title: '正常条目', description: '触发词', file: 'ok.md' })])
	// 字符数由常量推：正文比单文件红线还长就必超（frontmatter 只占几十字符）
	seedRaw(root, 'home', 'huge.md', `---\ntitle: 失控条目\ndescription: 触发词\ntype: project\n---\n\n${'字'.repeat(ENTRY_CHARS_RED)}\n`)
	const { code, stdout } = runScript([root, 'home'])
	assert.equal(code, 1, `超单文件红线须以 1 退出：\n${stdout}`)
	assert.deepEqual(violationIds(stdout), ['entry-file-size'], `只该由体量那一项判红：\n${stdout}`)
	assert.ok(stdout.includes('huge.md'), stdout)
})

test('wikilink 死链：只由那一项判红，活链不牵进来（stem 集跨段共享，跨段活链也不误伤）', () => {
	const root = join(base, 'dead-link')
	mkdirSync(root, { recursive: true })
	// 共享段的条目（落盘名 topic-0.md，stem＝topic-0）给本机条目的 [[topic-0]] 当所指：
	// stem 集是全库的，跨段指到就是活链
	seedSegment(root, SHARED_SEGMENT, [deriveIndexLine({ title: '共享条目', description: '触发词', file: 'topic-0.md' })])
	// 本机段陪衬条目与链接条目各一题：链接条目不得与陪衬条目撞 title（那是另一项的事）
	seedSegment(root, 'home', [deriveIndexLine({ title: '陪衬条目', description: '触发词', file: 'topic-0.md' })])
	seedRaw(root, 'home', 'link.md', '---\ntitle: 链接条目\ndescription: 触发词\ntype: project\n---\n\n见 [[topic-0]]，另见 [[ghost]]（全库没有这个名字）。\n')
	const { code, stdout } = runScript([root, 'home'])
	assert.equal(code, 1, `死链须以 1 退出：\n${stdout}`)
	assert.deepEqual(violationIds(stdout), ['entry-dead-link'], `只该由这一项判红：\n${stdout}`)
	assert.ok(stdout.includes('ghost') && stdout.includes('link.md'), `病灶须点名条目与所指不明的 stem：\n${stdout}`)
})

test('记忆根打错：退出 1 且由接线那项判红（扫到 0 条不等于没有问题）', () => {
	const missing = join(base, 'no-such-root-xyz')
	// 记忆根不存在 ⇒ 扫不到任何段，而缺省形态会一路走到「全部达标」：这是与空跑同族的假绿
	const { code, stdout } = runScript([missing, 'home'])
	assert.equal(code, 1, `记忆根打错不得假绿：\n${stdout}`)
	assert.ok(violationIds(stdout).includes('memory-root-wired'), `须由 memory-root-wired 判红：\n${stdout}`)
	assert.ok(!stdout.includes('全部达标'), stdout)
})

test('显式给机器 id 而本机段目录缺席：退出 1 且指路条目迁移（空目录与首跑不可区分，故只判目录在场、不要求有条目）', () => {
	const root = join(base, 'machine-missing')
	seedSegment(root, SHARED_SEGMENT, [deriveIndexLine({ title: '共享条目', description: '触发词', file: 'shared-topic.md' })])
	const { code, stdout } = runScript([root, 'home'])
	assert.equal(code, 1, `本机段目录缺席须以 1 退出：\n${stdout}`)
	assert.ok(violationIds(stdout).includes('machine-arg'), `须由 machine-arg 判红：\n${stdout}`)
	assert.ok(stdout.includes('先做条目迁移'), stdout)
	assert.ok(!stdout.includes('全部达标'), stdout)
})

test('不传第二个实参：机器 id 取主机名，本机段目录在场即绿，报告印出来源是主机名', () => {
	const root = join(base, 'default-host')
	mkdirSync(root, { recursive: true })
	seedSegment(root, SHARED_SEGMENT, [deriveIndexLine({ title: '共享条目', description: '触发词', file: 'shared-topic.md' })])
	seedSegment(root, currentMachineId(), [deriveIndexLine({ title: '本机条目', description: '触发词', file: 'machine-topic.md' })])
	const { code, stdout } = runScript([root])
	assert.equal(code, 0, `默认主机名路径须绿：\n${stdout}`)
	assert.ok(stdout.includes(`机器 id（决定本机段）：${currentMachineId()}（主机名 ${hostname()}）`), stdout)
})
