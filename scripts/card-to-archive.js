// Convert exactly one validated contributor card to the JSON archive.
// The caller must use a trusted checkout and commit the complete result together.
// Existing entries are immutable: updates or conflicts require a reviewed migration.

'use strict'

const fs = require('fs')
const path = require('path')
const cheerio = require('cheerio')
const { validateCard } = require('./validate-card')

const CARDS_DIR = 'cards'
const ARCHIVE_DIR = 'archive/json'
const MANIFEST = 'archive/manifest.json'
const MAX_ENTRIES_PER_FILE = 50

function requireSafeLink(href) {
  if (typeof href !== 'string' || /[<>"\x00-\x1f]/.test(href)) throw new Error('Invalid link')
  const url = new URL(href)
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new Error('Invalid link')
  return url
}

function safeText(value, attribute = false) {
  if (typeof value !== 'string' || /[<>\x00-\x08\x0b\x0c\x0e-\x1f]/.test(value) || (attribute && value.includes('"'))) {
    throw new Error('Unsafe card field')
  }
  return value
}

function loadCard(filename, username) {
  const cardPath = path.join(CARDS_DIR, filename)
  if (!fs.lstatSync(cardPath).isFile()) throw new Error('Card must be a regular file')
  const $ = cheerio.load(fs.readFileSync(cardPath, 'utf-8'), null, false)
  const roots = $.root().children()
  if (roots.length !== 1 || !roots.first().is('div.card')) throw new Error('Expected exactly one card fragment')
  const result = validateCard($, { mode: 'phase2' })
  if (!result.valid) throw new Error(result.errors.join('; '))
  const card = $('.card')
  if (!card.is('div') || ['.name', '.contact', '.about'].some(field => card.find(field).length !== 1)) {
    throw new Error('Card fields do not match the template')
  }
  if (card.find('.resources').length > 1) throw new Error('Multiple resource sections')

  let ownProfile = false
  const contacts = []
  card.find('.contact a').each((_, link) => {
    const href = $(link).attr('href')
    const url = requireSafeLink(href)
    if (
      ['github.com', 'www.github.com'].includes(url.hostname) &&
      url.pathname.replace(/\/$/, '').toLowerCase() === '/' + username
    )
      ownProfile = true
    const icon = $(link).prev().is('i') ? $(link).prev('i') : $(link).find('i')
    contacts.push({
      icon: safeText(icon.attr('class') || '', true),
      link: href,
      handle: safeText($(link).text().trim()),
    })
  })
  if (!ownProfile) throw new Error('Card must link to the filename owner’s public GitHub profile')

  const resources = []
  card.find('.resources li').each((_, item) => {
    const link = $(item).find('a')
    if (link.length !== 1) throw new Error('Each resource must have exactly one link')
    const href = link.attr('href')
    requireSafeLink(href)
    resources.push({
      title: safeText(link.attr('title') || '', true),
      link: href,
      text: safeText(link.text().trim()),
    })
  })

  return {
    username,
    name: safeText(card.find('.name').text().trim()),
    contacts,
    about: safeText(card.find('.about').text().trim()),
    resources,
  }
}

function archive(filename) {
  if (!/^[a-zA-Z0-9_-]+\.html$/.test(filename || '') || filename.toLowerCase() === 'template.html') {
    throw new Error('Only a contributor’s own named HTML card may be archived')
  }
  const username = path.basename(filename, '.html').toLowerCase()
  const cardPath = path.join(CARDS_DIR, filename)
  const card = loadCard(filename, username)

  // Validate every archive before changing anything; preserve legacy duplicates
  // and incomplete entries exactly as they are.
  const files = fs
    .readdirSync(ARCHIVE_DIR)
    .filter(file => /^archive_\d+\.json$/.test(file))
    .sort((a, b) => Number(a.match(/\d+/)[0]) - Number(b.match(/\d+/)[0]))
  if (files.some((file, index) => file !== `archive_${index + 1}.json`))
    throw new Error('Non-contiguous archive volumes')
  const oldManifest = fs.readFileSync(MANIFEST)
  const manifest = JSON.parse(oldManifest)
  const volumes = files.map(file => {
    const entries = JSON.parse(fs.readFileSync(path.join(ARCHIVE_DIR, file), 'utf8'))
    if (!Array.isArray(entries) || entries.some(entry => !entry || typeof entry !== 'object' || Array.isArray(entry))) {
      throw new Error(`Invalid archive: ${file}`)
    }
    return entries
  })
  const total = volumes.reduce((sum, entries) => sum + entries.length, 0)
  if (JSON.stringify(manifest.files) !== JSON.stringify(files) || manifest.totalArchivedCards !== total) {
    throw new Error('Archive manifest is inconsistent; stop before writing')
  }

  const existing = volumes
    .flat()
    .filter(entry => typeof entry.username === 'string' && entry.username.toLowerCase() === username)
  if (existing.length > 0) {
    throw new Error('Username already archived; use a reviewed update instead of overwriting historical data')
  }
  const lastEntries = volumes[volumes.length - 1] || []
  const createVolume = files.length === 0 || lastEntries.length >= MAX_ENTRIES_PER_FILE
  const targetFile = createVolume ? `archive_${files.length + 1}.json` : files[files.length - 1]
  const target = path.join(ARCHIVE_DIR, targetFile)
  const previousTarget = createVolume ? null : fs.readFileSync(target)
  const nextEntries = [...(createVolume ? [] : lastEntries), card]
  const nextManifest = {
    ...manifest,
    files: createVolume ? [...files, targetFile] : files,
    totalArchivedCards: total + 1,
  }

  // Stage both new JSON documents locally and publish only a complete result.
  // The source remains untouched on any failure; only the successful Git commit
  // should make the archive update and source removal visible.
  const staging = fs.mkdtempSync(path.join(ARCHIVE_DIR, '.archive-stage-'))
  const targetTemp = path.join(staging, 'volume.json')
  const manifestTemp = path.join(staging, 'manifest.json')
  let targetReplaced = false
  let manifestReplaced = false
  try {
    fs.writeFileSync(targetTemp, JSON.stringify(nextEntries, null, 2), { flag: 'wx' })
    fs.writeFileSync(manifestTemp, JSON.stringify(nextManifest, null, 2), { flag: 'wx' })
    fs.renameSync(targetTemp, target)
    targetReplaced = true
    fs.renameSync(manifestTemp, MANIFEST)
    manifestReplaced = true
    if (
      JSON.stringify(JSON.parse(fs.readFileSync(target))) !== JSON.stringify(nextEntries) ||
      JSON.stringify(JSON.parse(fs.readFileSync(MANIFEST))) !== JSON.stringify(nextManifest)
    )
      throw new Error('Archive read-back failed')
    fs.unlinkSync(cardPath)
  } catch (error) {
    if (manifestReplaced) fs.writeFileSync(MANIFEST, oldManifest)
    if (targetReplaced) {
      if (previousTarget === null) fs.unlinkSync(target)
      else fs.writeFileSync(target, previousTarget)
    }
    throw error
  } finally {
    fs.rmSync(staging, { recursive: true, force: true })
  }
  console.log(`Archived ${username}; preserved ${total} existing records, new total ${total + 1}`)
}

try {
  archive(process.argv[2])
} catch (error) {
  console.error(error.message)
  process.exitCode = 1
}
