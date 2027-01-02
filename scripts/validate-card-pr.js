// Read-only intake: fetch the exact PR's card as data, never execute its code.
'use strict'

const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { createHash } = require('node:crypto')
const { execFileSync } = require('node:child_process')
const cheerio = require('cheerio')

const SHA = /^[a-f0-9]{40}$/
const REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/
const LOGIN = /^[A-Za-z0-9_-]+$/
const CARD = /^cards\/([A-Za-z0-9_-]+)\.html$/
const ARCHIVE = /^archive\/(manifest\.json|json\/archive_[1-9][0-9]*\.json)$/
const MAX_BYTES = 65536

function requireCondition(ok, message) {
  if (!ok) throw new Error(message)
}

function eventContext(event, repository) {
  const pr = event.pull_request
  requireCondition(REPO.test(repository || ''), 'Invalid repository')
  requireCondition(
    pr &&
      Number.isSafeInteger(pr.number) &&
      pr.number > 0 &&
      LOGIN.test(pr.user?.login || '') &&
      SHA.test(pr.head?.sha || '') &&
      SHA.test(pr.base?.sha || '') &&
      pr.base?.ref === 'master' &&
      pr.base?.repo?.full_name?.toLowerCase() === repository.toLowerCase() &&
      REPO.test(pr.head?.repo?.full_name || ''),
    'Invalid or incomplete pull request event'
  )
  return {
    number: pr.number,
    author: pr.user.login.toLowerCase(),
    head: pr.head.sha,
    base: pr.base.sha,
    repo: repository,
    headRepo: pr.head.repo.full_name,
  }
}

function matchPR(pr, ctx) {
  requireCondition(
    pr.state === 'open' &&
      pr.number === ctx.number &&
      pr.user?.login?.toLowerCase() === ctx.author &&
      pr.head?.sha === ctx.head &&
      pr.base?.sha === ctx.base &&
      pr.base?.ref === 'master' &&
      pr.base?.repo?.full_name?.toLowerCase() === ctx.repo.toLowerCase() &&
      pr.head?.repo?.full_name?.toLowerCase() === ctx.headRepo.toLowerCase() &&
      Number.isSafeInteger(pr.changed_files) &&
      pr.changed_files >= 0,
    'PR changed, closed, or metadata unavailable; rerun against the current revision'
  )
}

function selectCard(files, ctx, changedCount) {
  requireCondition(Array.isArray(files) && files.length === changedCount, 'Incomplete PR file listing')
  const touches = f =>
    CARD.test(f.filename || '') ||
    CARD.test(f.previous_filename || '') ||
    (f.filename || '').startsWith('cards/') ||
    (f.previous_filename || '').startsWith('cards/')
  if (!files.some(touches)) return { kind: 'non-card' }
  requireCondition(
    !files.some(f =>
      [f.filename, f.previous_filename].some(p => typeof p === 'string' && p.toLowerCase() === 'cards/template.html')
    ),
    'Do not change the shared card template; copy it to your own file'
  )
  // A reviewed archive conversion is a different maintenance operation.
  // It is NOT a new card submission and remains subject to maintainer review.
  if (
    files.some(f => CARD.test(f.filename || '') && f.status === 'removed') &&
    files.every(
      f =>
        (CARD.test(f.filename || '') && f.status === 'removed' && !f.previous_filename) ||
        (ARCHIVE.test(f.filename || '') && ['added', 'modified'].includes(f.status) && !f.previous_filename)
    ) &&
    files.some(f => f.filename === 'archive/manifest.json' && f.status === 'modified') &&
    files.some(f => /^archive\/json\/archive_/.test(f.filename || ''))
  )
    return { kind: 'archive-review' }
  requireCondition(files.length === 1, 'A contributor PR must change exactly one card; remove unrelated changes')
  const file = files[0]
  const match = CARD.exec(file.filename || '')
  requireCondition(
    match &&
      ['added', 'modified'].includes(file.status) &&
      !file.previous_filename &&
      match[1].toLowerCase() === ctx.author &&
      SHA.test(file.sha || ''),
    'Submit only your own named HTML card; renaming or deleting cards requires maintainer review'
  )
  return { kind: 'card', filename: path.basename(file.filename), blob: file.sha, status: file.status }
}

function blobHash(bytes) {
  return createHash('sha1')
    .update('blob ' + bytes.length + '\0')
    .update(bytes)
    .digest('hex')
}

function decodeBlob(blob, expectedSha) {
  requireCondition(
    blob.sha === expectedSha &&
      blob.encoding === 'base64' &&
      Number.isSafeInteger(blob.size) &&
      blob.size > 0 &&
      blob.size <= MAX_BYTES &&
      typeof blob.content === 'string' &&
      blob.content.length <= MAX_BYTES * 2,
    'Invalid or oversized card data'
  )
  const bytes = Buffer.from(blob.content, 'base64')
  const digest = blobHash(bytes)
  requireCondition(bytes.length === blob.size && digest === expectedSha, 'Card blob does not match the reviewed PR')
  return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
}

function checkMarkup(html) {
  const $ = cheerio.load(html, null, false)
  const allowed = {
    div: ['class'],
    p: ['class'],
    a: ['href', 'target', 'rel', 'title'],
    i: ['class', 'aria-hidden'],
    ul: [],
    li: [],
    br: [],
    strong: [],
    em: [],
    b: [],
    span: ['class'],
  }
  requireCondition(
    $.root()
      .contents()
      .toArray()
      .every(node => node.type === 'comment' || (node.type === 'text' && !node.data.trim()) || node.type === 'tag'),
    'Unexpected content outside the card'
  )
  const roots = $.root().children()
  requireCondition(roots.length === 1 && roots.first().is('div.card'), 'Expected one card fragment')
  $('*').each((_, el) => {
    requireCondition(Object.hasOwn(allowed, el.name), 'Unsupported HTML in card')
    for (const name of Object.keys(el.attribs || {})) {
      requireCondition(allowed[el.name].includes(name), 'Unsupported HTML attribute in card')
    }
    if (el.name === 'a') {
      const href = $(el).attr('href')
      let url
      try {
        url = new URL(href)
      } catch {
        throw new Error('Every link must use a real HTTP or HTTPS URL')
      }
      requireCondition(
        ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password,
        'Every link must use a real HTTP or HTTPS URL'
      )
      const target = $(el).attr('target')
      requireCondition(!target || ['_blank', '_self'].includes(target), 'Unsupported link target')
    }
  })
}

function dryRun(root, card, html) {
  const cards = fs.readdirSync(path.join(root, 'cards'))
  const matches = cards.filter(name => name.toLowerCase() === card.filename.toLowerCase())
  requireCondition(
    card.status === 'added' ? matches.length === 0 : matches.length === 1 && matches[0] === card.filename,
    'Card already exists or changed since the PR was opened'
  )
  if (card.status === 'modified') {
    requireCondition(
      fs.lstatSync(path.join(root, 'cards', card.filename)).isFile(),
      'Existing card is not a regular file'
    )
  }
  checkMarkup(html)
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'intake-review-'))
  try {
    fs.mkdirSync(path.join(temp, 'cards'))
    fs.mkdirSync(path.join(temp, 'archive'))
    fs.cpSync(path.join(root, 'archive/json'), path.join(temp, 'archive/json'), { recursive: true })
    fs.copyFileSync(path.join(root, 'archive/manifest.json'), path.join(temp, 'archive/manifest.json'))
    fs.writeFileSync(path.join(temp, 'cards', card.filename), html, { flag: 'wx' })
    // Reuse the trusted converter's exact archive, owner and duplicate safeguards.
    execFileSync(process.execPath, [path.join(root, 'scripts/card-to-archive.js'), card.filename], {
      cwd: temp,
      timeout: 20000,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
  } catch {
    throw new Error('Archive dry-run failed; check card structure, profile ownership and duplicate username')
  } finally {
    fs.rmSync(temp, { recursive: true, force: true })
  }
}

function archiveSnapshot(root) {
  return new Map(
    [
      'archive/manifest.json',
      ...fs
        .readdirSync(path.join(root, 'archive/json'))
        .filter(name => /^archive_[1-9][0-9]*\.json$/.test(name))
        .map(name => 'archive/json/' + name),
    ].map(name => [name, blobHash(fs.readFileSync(path.join(root, name)))])
  )
}

function verifyArchiveReview(root, files) {
  const removed = files
    .filter(f => f.status === 'removed')
    .map(f => f.filename)
    .sort()
  requireCondition(
    removed.length > 0 && removed.length <= 20,
    'Review archive conversions in batches of up to 20 cards'
  )
  const before = archiveSnapshot(root)
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'archive-pr-review-'))
  try {
    fs.mkdirSync(path.join(temp, 'cards'))
    fs.mkdirSync(path.join(temp, 'archive'))
    fs.cpSync(path.join(root, 'archive/json'), path.join(temp, 'archive/json'), { recursive: true })
    fs.copyFileSync(path.join(root, 'archive/manifest.json'), path.join(temp, 'archive/manifest.json'))
    for (const filename of removed) {
      requireCondition(
        CARD.test(filename) && fs.lstatSync(path.join(root, filename)).isFile(),
        'Expected an existing contributor card'
      )
      fs.copyFileSync(path.join(root, filename), path.join(temp, filename))
      execFileSync(process.execPath, [path.join(root, 'scripts/card-to-archive.js'), path.basename(filename)], {
        cwd: temp,
        timeout: 20000,
        stdio: ['ignore', 'pipe', 'pipe'],
      })
    }
    const after = archiveSnapshot(temp)
    const changed = [...after].filter(([name, digest]) => before.get(name) !== digest)
    const proposed = files.filter(f => f.status !== 'removed')
    requireCondition(
      changed.length === proposed.length &&
        changed.every(([name, digest]) =>
          proposed.some(
            f => f.filename === name && f.sha === digest && f.status === (before.has(name) ? 'modified' : 'added')
          )
        ),
      'Archive PR differs from the trusted converter result; preserve all historical records'
    )
  } finally {
    fs.rmSync(temp, { recursive: true, force: true })
  }
}

function readAPI(endpoint, { paginated = false } = {}) {
  return JSON.parse(
    execFileSync('gh', ['api', ...(paginated ? ['--paginate', '--slurp'] : []), endpoint], {
      encoding: 'utf8',
      timeout: 60000,
      maxBuffer: 16 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
  )
}

function review(event, repository, root, api = readAPI, validate = dryRun) {
  const ctx = eventContext(event, repository)
  const endpoint = 'repos/' + ctx.repo + '/pulls/' + ctx.number
  const first = api(endpoint)
  matchPR(first, ctx)
  const pages = api(endpoint + '/files?per_page=100', { paginated: true })
  requireCondition(Array.isArray(pages) && pages.every(Array.isArray), 'PR file listing unavailable')
  const card = selectCard(pages.flat(), ctx, first.changed_files)
  if (card.kind === 'card') {
    const blob = api('repos/' + ctx.headRepo + '/git/blobs/' + card.blob)
    validate(root, card, decodeBlob(blob, card.blob))
  } else if (card.kind === 'archive-review') {
    verifyArchiveReview(root, pages.flat())
  }
  matchPR(api(endpoint), ctx)
  return card.kind
}

if (require.main === module) {
  try {
    const kind = review(
      JSON.parse(fs.readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8')),
      process.env.GITHUB_REPOSITORY,
      process.cwd()
    )
    console.log(
      kind === 'card'
        ? 'Card validated against trusted archive. Ready for maintainer review.'
        : kind === 'archive-review'
          ? 'Exact archive conversion verified. Ready for maintainer review.'
          : 'Not a new-card submission; requires the normal maintainer review process.'
    )
  } catch (error) {
    // Log content as a single bounded line, never as workflow commands.
    console.error(
      'Intake validation failed: ' +
        String(error.message)
          .replace(/[\r\n\x00-\x1f]/g, ' ')
          .slice(0, 2000)
    )
    process.exitCode = 1
  }
}

module.exports = { eventContext, selectCard, decodeBlob, checkMarkup, dryRun, verifyArchiveReview, review }
