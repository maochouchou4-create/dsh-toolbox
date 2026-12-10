#!/usr/bin/env node
/**
 * 记忆读取闲置清单：哪些记忆条目很久没被 Agent 打开过。采集与渲染在同目录的 read-idle.mjs
 * （模块），这里只取参、跑、打印——薄壳不带「被直接运行才执行」的守卫，理由同体检脚本。
 *
 * 用法：node scripts/memory-read-idle.mjs [记忆根|记忆目录] [--sessions 会话日志目录] [--out 输出目录]
 * 记忆根与体检脚本同形同默认；会话日志目录默认 <DSH home>/sessions；清单落 <记忆根>/实施方案/ 下
 * （.xlsx，全表只进文件），对话里只印摘要。
 * 要 Node ≥ 22.15（读 zstd 压缩的会话日志）与本仓的 devDependencies（写 xlsx 的 exceljs）。
 * 退出码：0＝清单已写盘；1＝出错（参数不认识、日志格式比认得的新、目录不在、扫到 0 条），此时不出清单。
 */
import process from 'node:process'
import { readOptions, run } from './read-idle.mjs'

try {
	const { summary } = await run(readOptions())
	console.log(summary)
} catch (error) {
	console.error(`[memory-read-idle] ${error instanceof Error ? error.message : String(error)}`)
	process.exitCode = 1
}
