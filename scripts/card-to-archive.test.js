// Run with: node --test scripts/card-to-archive.test.js
// Tests use disposable synthetic archives; never the repository's real JSON.

'use strict'

const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { spawnSync } = require('node:child_process')

const script = path.join(__dirname, 'card-to-archive.js')
const html =
  '<div class="card"><p class="name">Test Person</p><p class="contact"><i class="fab fa-github"></i><a href="https://github.com/test-user">test-user</a></p><p class="about">Learning about systems &amp; design.</p><div class="resources"><ul><li><a href="https://example.org/docs" title="Docs">Docs</a></li></ul></div></div>'
const legacy = [
  { name: 'Legacy no username' },
  { username: 'old', name: 'Old' },
  { username: 'old', name: 'Old duplicate' },
]

function fixture(t, { records = legacy, total = records.length, body = html, corrupt = false } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'card-archive-test-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  fs.mkdirSync(path.join(root, 'cards'))
  fs.mkdirSync(path.join(root, 'archive/json'), { recursive: true })
  const write = (name, content) => fs.writeFileSync(path.join(root, name), content)
  write('cards/template.html', 'unchanged template')
  write('cards/other.html', 'unchanged other')
  write('cards/test-user.html', body)
  write('archive/json/archive_1.json', corrupt ? 'invalid' : JSON.stringify(records))
  write('archive/manifest.json', JSON.stringify({ files: ['archive_1.json'], totalArchivedCards: total }))
  const read = name => fs.readFileSync(path.join(root, name), 'utf8')
  function snapshot(dir = root, prefix = '') {
    return Object.fromEntries(
      fs.readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
        const name = path.join(prefix, entry.name)
        return entry.isDirectory() ? Object.entries(snapshot(path.join(dir, entry.name), name)) : [[name, read(name)]]
      })
    )
  }
  const run = (name = 'test-user.html') => spawnSync(process.execPath, [script, name], { cwd: root, encoding: 'utf8' })
  return { root, read, snapshot, run }
}

test('append preserves legacy records and other cards', t => {
  const f = fixture(t)
  const before = f.snapshot()
  const result = f.run()
  assert.equal(result.status, 0, result.stderr)
  const records = JSON.parse(f.read('archive/json/archive_1.json'))
  assert.deepEqual(records.slice(0, -1), legacy)
  assert.equal(records.at(-1).username, 'test-user')
  assert.equal(records.at(-1).about, 'Learning about systems & design.')
  assert.equal(JSON.parse(f.read('archive/manifest.json')).totalArchivedCards, 4)
  assert.equal(f.read('cards/template.html'), before['cards/template.html'])
  assert.equal(f.read('cards/other.html'), before['cards/other.html'])
  assert.equal(fs.existsSync(path.join(f.root, 'cards/test-user.html')), false)
})

test('rollover preserves the previous volume byte-for-byte', t => {
  const f = fixture(t, { records: Array.from({ length: 50 }, (_, i) => ({ name: String(i) })) })
  const before = f.snapshot()
  const result = f.run()
  assert.equal(result.status, 0, result.stderr)
  assert.equal(f.read('archive/json/archive_1.json'), before['archive/json/archive_1.json'])
  assert.equal(JSON.parse(f.read('archive/json/archive_2.json')).length, 1)
})

const failureCases = [
  ['duplicate username', { records: [{ username: 'TEST-USER', name: 'Existing' }] }],
  ['inconsistent manifest', { total: 99 }],
  ['protected template', {}, 'template.html'],
  ['mismatched owner', { body: html.replace('/test-user', '/other') }],
  ['multiple cards', { body: html + html }],
  ['unsafe resource URL', { body: html.replace('https://example.org/docs', 'javascript:alert(1)') }],
  ['malformed archive', { corrupt: true }],
  ['path outside cards', {}, '../test-user.html'],
  ['extra markup outside card', { body: '<p>Not a card</p>' + html }],
]
for (const [name, options, filename] of failureCases) {
  test(name + ' fails without changing any source or archive file', t => {
    const f = fixture(t, options)
    const before = f.snapshot()
    assert.notEqual(f.run(filename).status, 0)
    assert.deepEqual(f.snapshot(), before)
  })
}
