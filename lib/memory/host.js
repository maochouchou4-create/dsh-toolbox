/**
 * 机器身份＝主机名：装配时读一次 os.hostname()，归一化成本机段目录名（machines/<id>/）。
 * 身份不再来自配置（各机 profile 不必写 machine 键）：换机器、换 profile 都不必重配，
 * 也没有「未配置」这一档。
 *
 * 归一化只做四件事：小写、取点号前主名、非 [a-z0-9-] 折中划线、裁 63。不保证首字符是
 * 字母数字——非 ASCII 名或下划线开头会折成前导 `-`，过不了 core 的 MACHINE_ID_RE，
 * 按不兜底的口径如实报错（用户定：有问题找不到记忆就现场改，不设回退）。
 * 纯函数、零 node:fs（imports.test 的直连判定表登记为 false）。
 */
import { hostname } from 'node:os'

export function machineIdFromHostname(host) {
	const base = String(host).toLowerCase().split('.')[0]
	return base.replace(/[^a-z0-9-]/g, '-').slice(0, 63)
}

export function currentMachineId() {
	return machineIdFromHostname(hostname())
}
