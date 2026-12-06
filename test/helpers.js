/**
 * 测试夹具的共用件：条目正文模板、仓内路径常量、临时根、记忆树。
 * 条目模板只有一份（frontmatter 是契约）；临时根的删除登记在 node:test 的 t.after 上，
 * 用例正文不各写一份删除样板。
 */
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, rmdirSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

export const entry = (title, description, body = '正文', type = 'project') => `---\ntitle: ${title}\ndescription: ${description}\ntype: ${type}\n---\n\n${body}\n`

const ROOT_DIR = join(dirname(fileURLToPath(import.meta.url)), '..')
export const LIB_DIR = join(ROOT_DIR, 'lib')
export const SCRIPTS_DIR = join(ROOT_DIR, 'scripts')

/**
 * 递归删一棵临时树。不用 rmSync／rmdirSync 的 recursive：Node v24.13.0 在 Windows 上，被删路径的
 * 末段（basename）非 ASCII 会让整个进程以 0xC0000409 死掉（父目录非 ASCII 无害；不带 recursive
 * 的 rmdirSync 与 unlinkSync 都不受影响），而临时树里装的正是测试自己造的条目名。
 */
const removeTempRoot = (dir) => {
	if (!existsSync(dir)) return
	for (const name of readdirSync(dir)) {
		const child = join(dir, name)
		if (lstatSync(child).isDirectory()) removeTempRoot(child)
		else unlinkSync(child)
	}
	rmdirSync(dir)
}

/** 一个可写的临时根，删除交给 t.after。脱离 node:test 上下文当场报错：否则目录没人删，静默泄漏到下次清 tmp。 */
export const tempRoot = (t, label) => {
	if (typeof t?.after !== 'function') {
		throw new Error('tempRoot 须在 node:test 的上下文里调（before((t) => …)／test((t) => …) 拿得到 t）')
	}
	const dir = mkdtempSync(join(tmpdir(), `dsh-${label}-`))
	t.after(() => removeTempRoot(dir))
	return dir
}

/** 夹具只在给定目录底下加一层：空名会被 join 落回上一层（多个用例的树叠成一棵），带分隔符会造出更深一层。 */
const assertSingleLevelName = (value, who) => {
	if (typeof value !== 'string' || value.trim() === '') {
		throw new Error(`${who} 须是非空串，实得 ${JSON.stringify(value) ?? String(value)}`)
	}
	if (value.includes('/') || value.includes('\\') || value === '..' || value === '.') {
		throw new Error(`${who}「${value}」带路径分隔符或路径穿越：夹具只在上一层目录底下建一层`)
	}
}

/**
 * 在 base 下建一棵可写的记忆树：store（＝<root>/memory，顶层就是共享段）＋可选的
 * machines/<机器id>（那台机器的私有段）。给 machineId 就顺带建私有段（没给的那一档
 * machineDir 是 undefined，调用方据此知道这条用例只碰共享段）。
 */
export const memoryTree = (base, name, machineId) => {
	assertSingleLevelName(name, 'memoryTree 的名字')
	const root = join(base, name)
	const store = join(root, 'memory')
	mkdirSync(store, { recursive: true })
	if (machineId === undefined) return { root, store, machineDir: undefined }
	assertSingleLevelName(machineId, 'memoryTree 的机器 id')
	const machineDir = join(store, 'machines', machineId)
	mkdirSync(machineDir, { recursive: true })
	return { root, store, machineDir }
}
