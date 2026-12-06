import { test } from 'node:test'
import assert from 'node:assert/strict'
import { hostname } from 'node:os'
import { currentMachineId, machineIdFromHostname } from '../lib/memory/host.js'

test('主机名归一化：小写、取点号前主名、非 [a-z0-9-] 折中划线、裁 63；currentMachineId 与 os.hostname 同源', () => {
	assert.equal(machineIdFromHostname('DESKTOP-HE47H3K'), 'desktop-he47h3k')
	assert.equal(machineIdFromHostname('Work-PC.corp.local'), 'work-pc', '取点号前主名')
	assert.equal(machineIdFromHostname('my_pc_01'), 'my-pc-01', '下划线折成中划线')
	assert.equal(machineIdFromHostname('a'.repeat(80)).length, 63, '裁到 63')
	assert.equal(currentMachineId(), machineIdFromHostname(hostname()))
})
