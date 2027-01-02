'use strict'

const { test } = require('node:test')
const assert = require('node:assert/strict')
const { createHash } = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')
const os = require('node:os')
const {
  eventContext,
  selectCard,
  decodeBlob,
  checkMarkup,
  dryRun,
  verifyArchiveReview,
  review,
} = require('./validate-card-pr')

const repo = 'example/project'
const head = '1'.repeat(40)
const base = '2'.repeat(40)
const event = {
  pull_request: {
    number: 42,
    state: 'open',
    user: { login: 'test-user' },
    changed_files: 1,
    head: { sha: head, repo: { full_name: 'test-user/project' } },
    base: { sha: base, ref: 'master', repo: { full_name: repo } },
  },
}
const ctx = eventContext(event, repo)
const html =
  '<div class="card"><p class="name">Test Person</p><p class="contact"><a href="https://github.com/test-user"><i class="fab fa-github"></i>test-user</a></p><p class="about">Learning systems</p><div class="resources"><ul><li><a href="https://example.org/docs" title="Docs">Docs</a></li></ul></div></div>'
const bytes = Buffer.from(html)
const sha = createHash('sha1')
  .update('blob ' + bytes.length + '\0')
  .update(bytes)
  .digest('hex')
const file = { filename: 'cards/test-user.html', status: 'added', sha }
const blob = { sha, encoding: 'base64', size: bytes.length, content: bytes.toString('base64') }

test('valid exact revision reads only metadata and content and validates once', () => {
  const calls = []
  const api = (endpoint, options) => {
    calls.push(endpoint)
    if (endpoint.includes('/files?')) {
      assert.equal(options.paginated, true)
      return [[file]]
    }
    if (endpoint.includes('/git/blobs/')) return blob
    return event.pull_request
  }
  let count = 0
  assert.equal(
    review(event, repo, '/trusted', api, (root, card, content) => {
      count++
      assert.equal(root, '/trusted')
      assert.equal(card.filename, 'test-user.html')
      assert.equal(content, html)
    }),
    'card'
  )
  assert.equal(count, 1)
  assert.deepEqual(calls, [
    'repos/example/project/pulls/42',
    'repos/example/project/pulls/42/files?per_page=100',
    'repos/test-user/project/git/blobs/' + sha,
    'repos/example/project/pulls/42',
  ])
})

const failures = [
  ['another contributor', [{ ...file, filename: 'cards/other.html' }], 1],
  ['shared template', [{ ...file, filename: 'cards/Template.html' }], 1],
  ['template rename', [{ ...file, previous_filename: 'cards/template.html', status: 'renamed' }], 1],
  ['extra contributor card', [file, { ...file, filename: 'cards/other.html' }], 2],
  ['extra script', [file, { filename: 'scripts/other.js', status: 'modified' }], 2],
  ['deleted card', [{ ...file, status: 'removed' }], 1],
  ['unsafe path', [{ ...file, filename: 'cards/../test-user.html' }], 1],
  ['incomplete API listing', [file], 2],
]
for (const [name, files, count] of failures)
  test(name + ' is rejected', () => {
    assert.throws(() => selectCard(files, ctx, count))
  })
test('reviewed archive conversion is separate from intake', () => {
  assert.equal(
    selectCard(
      [
        { ...file, status: 'removed' },
        { filename: 'archive/manifest.json', status: 'modified' },
        { filename: 'archive/json/archive_36.json', status: 'modified' },
      ],
      ctx,
      3
    ).kind,
    'archive-review'
  )
})
test('non-card changes do not pretend to validate a contributor', () => {
  assert.equal(selectCard([{ filename: 'README.md', status: 'modified' }], ctx, 1).kind, 'non-card')
})
test('rejects stale metadata and changed blob', () => {
  assert.throws(() =>
    review(event, repo, '.', () => ({ ...event.pull_request, head: { ...event.pull_request.head, sha: base } }))
  )
  assert.throws(() => decodeBlob({ ...blob, content: Buffer.from('changed').toString('base64') }, sha))
  assert.throws(() => decodeBlob({ ...blob, size: 100000 }, sha))
})
test('rejects revision movement after data read', () => {
  let count = 0
  assert.throws(() =>
    review(
      event,
      repo,
      '.',
      endpoint => {
        if (endpoint.includes('/files?')) return [[file]]
        if (endpoint.includes('/git/blobs/')) return blob
        return ++count === 1 ? event.pull_request : { ...event.pull_request, state: 'closed' }
      },
      () => {}
    )
  )
})
test('canonical markup passes; unsafe or unexpected markup is rejected', () => {
  checkMarkup('<!-- template guidance -->' + html)
  for (const bad of [
    html.replace('class="card"', 'class="card" onclick="alert(1)"'),
    html.replace('Learning systems', '<img src=x>'),
    html.replace('https://example.org/docs', 'javascript:alert(1)'),
    html.replace('Learning systems', '<svg></svg>'),
    'extra' + html,
    html.replace('Learning systems', '<style>body{display:none}</style>'),
  ]) {
    assert.throws(() => checkMarkup(bad))
  }
})
test('dry-run preserves original archive, template and other cards', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'intake-test-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  fs.mkdirSync(path.join(root, 'cards'))
  fs.mkdirSync(path.join(root, 'archive/json'), { recursive: true })
  fs.mkdirSync(path.join(root, 'scripts'))
  fs.copyFileSync(path.join(__dirname, 'card-to-archive.js'), path.join(root, 'scripts/card-to-archive.js'))
  fs.copyFileSync(path.join(__dirname, 'validate-card.js'), path.join(root, 'scripts/validate-card.js'))
  fs.symlinkSync(
    path.dirname(path.dirname(require.resolve('cheerio/package.json'))),
    path.join(root, 'node_modules'),
    'dir'
  )
  const records = JSON.stringify([{ username: 'old', name: 'Old' }])
  const manifest = JSON.stringify({ files: ['archive_1.json'], totalArchivedCards: 1 })
  const write = (f, c) => fs.writeFileSync(path.join(root, f), c)
  const read = f => fs.readFileSync(path.join(root, f), 'utf8')
  write('cards/template.html', 'original template')
  write('cards/other.html', 'original other')
  write('archive/json/archive_1.json', records)
  write('archive/manifest.json', manifest)
  dryRun(root, { filename: 'test-user.html', status: 'added' }, html)
  assert.equal(read('archive/json/archive_1.json'), records)
  assert.equal(read('archive/manifest.json'), manifest)
  assert.equal(read('cards/template.html'), 'original template')
  assert.equal(read('cards/other.html'), 'original other')
  assert.equal(fs.existsSync(path.join(root, 'cards/test-user.html')), false)
  write('cards/test-user.html', html)
  const expected = [
    { username: 'old', name: 'Old' },
    {
      username: 'test-user',
      name: 'Test Person',
      contacts: [{ icon: 'fab fa-github', link: 'https://github.com/test-user', handle: 'test-user' }],
      about: 'Learning systems',
      resources: [{ title: 'Docs', link: 'https://example.org/docs', text: 'Docs' }],
    },
  ]
  const digest = value => {
    const bytes = Buffer.from(JSON.stringify(value, null, 2))
    return createHash('sha1')
      .update('blob ' + bytes.length + '\0')
      .update(bytes)
      .digest('hex')
  }
  const conversion = [
    { filename: 'cards/test-user.html', status: 'removed' },
    { filename: 'archive/json/archive_1.json', status: 'modified', sha: digest(expected) },
    {
      filename: 'archive/manifest.json',
      status: 'modified',
      sha: digest({ files: ['archive_1.json'], totalArchivedCards: 2 }),
    },
  ]
  verifyArchiveReview(root, conversion)
  assert.throws(() =>
    verifyArchiveReview(
      root,
      conversion.map(f => (f.filename.includes('archive_1') ? { ...f, sha: digest(expected.slice(1)) } : f))
    )
  )
  assert.equal(read('cards/test-user.html'), html)
  assert.equal(read('archive/json/archive_1.json'), records)
  assert.equal(read('archive/manifest.json'), manifest)
  fs.unlinkSync(path.join(root, 'cards/test-user.html'))
  write('archive/json/archive_1.json', JSON.stringify([{ username: 'TEST-USER' }]))
  assert.throws(() => dryRun(root, { filename: 'test-user.html', status: 'added' }, html))
  assert.equal(read('archive/json/archive_1.json'), JSON.stringify([{ username: 'TEST-USER' }]))
})
