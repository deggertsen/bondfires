#!/usr/bin/env node
// Deployment-key-only operator tool. State/media and secrets must live in an ignored directory.
//
// Backfills stored frames for existing segment recordings. For every ready
// recording without a frame it concatenates init.mp4 + segment-000000.m4s
// (admin reads through the private media Worker), lifts a frame about a second
// in with local ffmpeg, uploads it as thumbnail.jpg, and records the marker.
//
// Usage:
//   node scripts/backfill-segment-thumbnails.mjs <stateDir> [limitPerPass]
//   apps/mobile/build/mux-r2-migration-style secrets.json: { MEDIA_WORKER_SECRET }
// Re-running is safe: recordings with a marker are skipped.

import { spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { ConvexHttpClient } from 'convex/browser'

const stateDir = resolve(process.argv[2] ?? 'apps/mobile/build/thumbnail-backfill')
const limit = Number(process.argv[3] ?? 500)

const secrets = JSON.parse(readFileSync(resolve(stateDir, 'secrets.json'), 'utf8'))
const deployKey = readFileSync('.env.local', 'utf8')
  .match(/^CONVEX_DEPLOY_KEY=(.+)$/m)?.[1]
  ?.trim()
  .replace(/^['"]|['"]$/g, '')
if (!deployKey?.startsWith('prod:')) throw Error('Production deploy key required')
const client = new ConvexHttpClient('https://ideal-akita-27.convex.cloud')
client.setAdminAuth(deployKey)
const worker = 'https://bondfires-media.yooweb.workers.dev'
const headers = { Authorization: `Bearer ${secrets.MEDIA_WORKER_SECRET}` }

const hash = (bytes) => createHash('sha256').update(bytes).digest('hex')
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
/** Worker calls authenticate by default. Retries network hiccups and 5xx only. */
async function request(url, options = {}, retryCount = 0) {
  const { headers: extraHeaders, ...rest } = options
  const response = await fetch(url, {
    ...rest,
    headers: { ...headers, ...extraHeaders },
    signal: AbortSignal.timeout(120000),
  })
  if (response.ok || response.status === 409) return response
  const transient = response.status === 429 || response.status >= 500
  if (transient && retryCount < 4) {
    await sleep(1000 * 2 ** retryCount)
    return request(url, options, retryCount + 1)
  }
  throw Error(`HTTP ${response.status} ${new URL(url).pathname}`)
}
async function command(name, args) {
  return new Promise((resolveCommand, reject) => {
    const spawned = spawn(name, args)
    let out = ''
    let err = ''
    spawned.stdout.on('data', (bytes) => {
      out += bytes
    })
    spawned.stderr.on('data', (bytes) => {
      err = (err + bytes).slice(-4000)
    })
    spawned.on('error', reject)
    spawned.on('exit', (code) =>
      code === 0 ? resolveCommand(out) : reject(Error(`${name} failed (${code}): ${err}`)),
    )
  })
}

async function extractFrame(recordingId, folder) {
  const initialization = resolve(folder, 'init.mp4')
  const firstFragment = resolve(folder, 'segment-000000.m4s')
  const source = resolve(folder, 'source.mp4')
  const output = resolve(folder, 'thumbnail.jpg')
  await request(`${worker}/v1/${recordingId}/init.mp4`)
    .then((response) => response.arrayBuffer())
    .then((buffer) => writeFileSync(initialization, Buffer.from(buffer)))
  await request(`${worker}/v1/${recordingId}/segment-000000.m4s`)
    .then((response) => response.arrayBuffer())
    .then((buffer) => writeFileSync(firstFragment, Buffer.from(buffer)))
  writeFileSync(source, Buffer.concat([readFileSync(initialization), readFileSync(firstFragment)]))
  // Fast ladder: 1s preferred, then mid-clip, then the opening frame.
  for (const seek of ['1.0', '0.5', '0']) {
    try {
      await command('ffmpeg', [
        '-v',
        'error',
        '-xerror',
        '-y',
        '-ss',
        seek,
        '-i',
        source,
        '-frames:v',
        '1',
        '-vf',
        'scale=400:-2',
        '-q:v',
        '5',
        output,
      ])
      const bytes = readFileSync(output)
      if (bytes.length > 4 && bytes.length <= 512_000) return bytes
    } catch {
      // try the next seek
    }
  }
  return null
}

/** Returns the {checksum,size} actually stored in R2 for a lost-receipt frame. */
async function storedThumbnail(recordingId) {
  try {
    const response = await request(`${worker}/v1/${recordingId}/thumbnail.jpg`, { method: 'HEAD' })
    const checksum = (response.headers?.get('x-content-sha256') ?? '').toLowerCase()
    const size = Number(response.headers?.get('content-length') ?? 0)
    if (!/^[a-f0-9]{64}$/.test(checksum) || size < 1) return null
    return { checksum, size }
  } catch {
    return null
  }
}

async function backfill(recordingId) {
  const folder = resolve(stateDir, recordingId)
  mkdirSync(folder, { recursive: true })
  const markerPath = resolve(folder, 'done.json')
  if (existsSync(markerPath)) return { id: recordingId, status: 'already-complete' }
  const frame = await extractFrame(recordingId, folder)
  if (!frame) {
    writeFileSync(markerPath, JSON.stringify({ status: 'no-frame', at: Date.now() }))
    return { id: recordingId, status: 'no-frame' }
  }
  let checksum
  let size
  const stored = await request(`${worker}/v1/${recordingId}/thumbnail.jpg`, {
    method: 'PUT',
    headers: { 'Content-Type': 'image/jpeg', 'Content-Length': String(frame.length) },
    body: frame,
  }).catch((error) => ({ error }))
  if (stored.error) {
    if (!String(stored.error).includes('409')) throw stored.error
    // R2 already holds a frame this device never heard back from (lost receipt).
    // Reconcile with the stored bytes; our rejected frame never gets marked.
    const existing = await storedThumbnail(recordingId)
    if (!existing) return { id: recordingId, status: 'conflict-unresolvable' }
    checksum = existing.checksum
    size = existing.size
  } else {
    checksum = hash(frame)
    size = frame.length
    const storedChecksumHeader = (stored.headers?.get('x-content-sha256') ?? '').toLowerCase()
    if (storedChecksumHeader && storedChecksumHeader !== checksum) {
      throw Error(`Checksum mismatch for ${recordingId}`)
    }
  }
  await client.mutation('segmentMedia:markThumbnail', { recordingId, checksum, size })
  writeFileSync(markerPath, JSON.stringify({ checksum, at: Date.now() }))
  return { id: recordingId, status: 'ok' }
}

mkdirSync(stateDir, { recursive: true })
let cursor = null
let processed = 0
const results = []
let failures = 0
// Walk every page: candidate pages can be empty once recordings got marked
// out of band, so emptiness never means completion. Only a null cursor does.
while (processed < limit) {
  const page = await client.query('segmentMedia:backfillPage', { cursor })
  if (!page?.recordingIds) break
  for (const recordingId of page.recordingIds) {
    if (processed >= limit) break
    try {
      results.push(await backfill(recordingId))
    } catch (error) {
      failures += 1
      console.error(`${recordingId}: ${error.message ?? error}`)
      results.push({ id: recordingId, status: 'error', error: String(error).slice(0, 200) })
    }
    processed += 1
  }
  cursor = page.cursor ?? null
  if (!cursor) break
}
if (failures > 0) process.exitCode = 1

console.error(JSON.stringify(results, null, 2))
const counts = results.reduce((acc, item) => {
  acc[item.status] = (acc[item.status] ?? 0) + 1
  return acc
}, {})
console.error('Summary:', counts)
if (existsSync(resolve(stateDir, 'run.log'))) rmSync(resolve(stateDir, 'run.log'))
writeFileSync(
  resolve(
    stateDir,
    `run-${new Date().toISOString().replace(/[:.]/g, '-')}-${randomUUID().slice(0, 8)}.json`,
  ),
  JSON.stringify(results, null, 2),
  { mode: 0o600 },
)
