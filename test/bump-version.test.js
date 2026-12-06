import { test } from 'node:test'
import assert from 'node:assert/strict'
import { bumpVersion, needsBump, replaceVersion } from '../scripts/version.mjs'

const TABBED = `{
\t"name": "probe",
\t"version": "2.0.0",
\t"scripts": {
\t\t"test": "node --test"
\t}
}
`

test('bumpVersion：patch／minor／major 各升一位，进位时低位归零', () => {
	assert.equal(bumpVersion('2.0.0'), '2.0.1')
	assert.equal(bumpVersion('2.0.0', 'patch'), '2.0.1')
	assert.equal(bumpVersion('1.9.9', 'patch'), '1.9.10')
	assert.equal(bumpVersion('1.8.0', 'minor'), '1.9.0')
	assert.equal(bumpVersion('1.9.9', 'minor'), '1.10.0')
	assert.equal(bumpVersion('1.9.9', 'major'), '2.0.0')
})

test('replaceVersion：只换 version 的值，tab 缩进与行尾原样', () => {
	const next = replaceVersion(TABBED, '2.0.1')
	assert.equal(next, TABBED.replace('"2.0.0"', '"2.0.1"'))
	assert.equal(next.split('\n').length, TABBED.split('\n').length)
	assert.ok(next.includes('\t"version": "2.0.1",'))
	assert.ok(!next.includes('"2.0.0"'))
})

test('needsBump：动了 lib/ 且版本与 HEAD 相同才升', () => {
	const bumped = { paths: ['lib/x.js'], currentVersion: '2.0.0', headVersion: '2.0.0' }
	assert.equal(needsBump(bumped), true)
	assert.equal(needsBump({ ...bumped, currentVersion: '2.1.0' }), false)
	assert.equal(needsBump({ ...bumped, paths: ['AGENTS.md', 'package.json'] }), false)
	assert.equal(needsBump({ ...bumped, headVersion: null }), false)
	assert.equal(needsBump({ ...bumped, currentVersion: null }), false)
})
