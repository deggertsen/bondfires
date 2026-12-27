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
const concurrency = Number(process.argv[4] ?? 4)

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
async function request(url, options = {}, retryCount = 0) {
  try {
    const response = await fetch(url, { ...options, signal: AbortSignal.timeout(120000) })
    if (!response.ok) throw Error(`HTTP ${response.status} ${new URL(url).pathname}`)
    return response
  } catch (error) {
    if (retryCount >= 4) throw error
    await sleep(1000 * 2 ** retryCount)
    return request(url, options, retryCount + 1)
  }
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
  const checksum = hash(frame)
  const response = await request(`${worker}/v1/${recordingId}/thumbnail.jpg`, {
    method: 'PUT',
    headers: { ...headers, 'Content-Type': 'image/jpeg', 'Content-Length': String(frame.length) },
    body: frame,
  }).catch((error) => ({ error }))
  if (response.error && !String(response.error).includes('409')) throw response.error
  const storedHeader = (response.headers?.get('x-content-sha256') ?? '').toLowerCase()
  if (storedHeader && storedHeader !== checksum) throw Error(`Checksum mismatch for ${recordingId}`)
  await client.mutation('segmentMedia:markThumbnail', {
    recordingId,
    checksum,
    size: frame.length,
  })
  writeFileSync(markerPath, JSON.stringify({ checksum, size: frame.length, at: Date.now() }))
  return { id: recordingId, status: 'ok' }
}

mkdirSync(stateDir, { recursive: true })
let cursor = null
let processed = 0
const results = []
while (processed < limit) {
  const page = await client.query('segmentMedia:backfillPage', { cursor })
  if (!page?.recordingIds?.length) break
  for (let index = 0; index < page.recordingIds.length && processed < limit; index += concurrency) {
    const batch = page.recordingIds.slice(index, index + concurrency)
    for (const recordingId of batch) {
      try {
        results.push(await backfill(recordingId))
      } catch (error) {
        console.error(`${recordingId}: ${error.message ?? error}`)
        results.push({ id: recordingId, status: 'error', error: String(error).slice(0, 200) })
      }
      processed += 1
    }
  }
  cursor = page.cursor
  if (!cursor) break
}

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
