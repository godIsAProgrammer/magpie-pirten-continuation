/** Builds a redacted monitoring snapshot for the Magpie plugin page.
 * Contains only counters, status codes, truncated hashes, and timings —
 * never prompts, responses, credentials, aliases, or raw session IDs.
 */
import { existsSync, lstatSync, mkdirSync, openSync, closeSync, readdirSync, readFileSync, readSync, renameSync, statSync, unlinkSync, writeFileSync, fsyncSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { homedir } from 'node:os'
import { randomUUID } from 'node:crypto'
import { invalidUpstreams, providerRoutes } from './routes.mjs'
import { createRedactor } from '../pirten-continuation.middleware.js'
import { classifyWire } from './probe.mjs'

const USAGE_TAIL_BYTES = 2 * 1024 * 1024
const CACHED_MEDIA_RE = /^[a-f0-9]{64}\.(png|jpg|webp|gif|bmp|tiff|mp3|wav|ogg|opus|flac|aac|m4a|webm|mp4|mov|mkv|avi|mpeg|pdf|txt|md|csv|json|xml|zip|docx|xlsx|pptx)$/
const MAX_USAGE_EVENTS = 15

function classifyError(status, err) {
  if (status >= 200 && status < 300) return 'ok'
  if (status === 504) return 'timeout'
  if (status === 499) return 'cancelled'
  if (status === 403) return 'no_subscription'
  const category = classifyWire(err, status)
  if (category) return category
  if (status >= 400) return 'other_err'
  return 'unknown'
}

function readJsonTail(filePath, maxBytes = USAGE_TAIL_BYTES) {
  if (!existsSync(filePath)) return []
  let size = 0
  try { size = statSync(filePath).size } catch { return [] }
  if (size <= 0) return []
  const start = Math.max(0, size - maxBytes)
  const buf = Buffer.alloc(size - start)
  let fd
  try {
    fd = openSync(filePath, 'r')
    const bytesRead = requireReadSync(fd, buf, start)
    const text = buf.subarray(0, bytesRead).toString('utf8')
    const lines = text.split('\n')
    if (start > 0) lines.shift()
    return lines
  } catch {
    return []
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

function requireReadSync(fd, buf, position) {
  let offset = 0
  while (offset < buf.length) {
    const n = readSync(fd, buf, offset, buf.length - offset, position + offset)
    if (n <= 0) break
    offset += n
  }
  return offset
}

function readSessionsSummary(stateFile) {
  if (!existsSync(stateFile)) return { total: 0, maxCount: 0, items: [] }
  try {
    const raw = JSON.parse(readFileSync(stateFile, 'utf8'))
    if (!raw || raw.version !== 2 || !raw.sessions || typeof raw.sessions !== 'object') {
      return { total: 0, maxCount: 0, items: [] }
    }
    const items = []
    let maxCount = 0
    for (const [key, row] of Object.entries(raw.sessions)) {
      if (!/^[a-f0-9]{64}$/.test(key) || !row || !Number.isSafeInteger(row.count) || row.count < 0) continue
      if (row.count > maxCount) maxCount = row.count
      items.push({ idShort: key.slice(0, 8), count: row.count })
    }
    items.sort((a, b) => b.count - a.count)
    return { total: items.length, maxCount, items: items.slice(0, 20) }
  } catch {
    return { total: 0, maxCount: 0, items: [] }
  }
}

function readMediaCacheSummary(mediaDir) {
  if (!existsSync(mediaDir)) return { count: 0, totalKB: 0 }
  try {
    let count = 0
    let totalBytes = 0
    for (const name of readdirSync(mediaDir)) {
      if (!CACHED_MEDIA_RE.test(name)) continue
      const info = lstatSync(join(mediaDir, name))
      if (!info.isFile() || info.isSymbolicLink()) continue
      count++
      totalBytes += info.size
    }
    return { count, totalKB: Math.round(totalBytes / 1024) }
  } catch {
    return { count: 0, totalKB: 0 }
  }
}

function readUsageSummary(usageFile, ids) {
  const counts = { total: 0, ok: 0, turns: 0, context: 0, contextNear: 0, session100: 0, sessionContext: 0, imageBlocked: 0, sensitiveBlocked: 0, noSub403: 0, cancelled: 0, otherErr: 0 }
  const recent = []
  const lines = readJsonTail(usageFile)
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim()
    if (!line) continue
    let d
    try { d = JSON.parse(line) } catch { continue }
    if (!ids.includes(d?.provider)) continue
    counts.total++
    const status = Number(d.status) || 0
    const category = classifyError(status, d.err || d.error)
    if (category === 'ok') counts.ok++
    else if (category === 'turns') counts.turns++
    else if (category === 'context') counts.context++
    else if (category === 'context_near') counts.contextNear++
    else if (category === 'session_100' || category === 'call_limit') counts.session100++
    else if (category === 'session_context') counts.sessionContext++
    else if (category === 'sensitive_blocked') counts.sensitiveBlocked++
    else if (category === 'image_blocked') counts.imageBlocked++
    else if (category === 'no_subscription') counts.noSub403++
    else if (category === 'cancelled') counts.cancelled++
    else counts.otherErr++
    if (recent.length < MAX_USAGE_EVENTS) {
      recent.push({
        provider: d.provider,
        time: typeof d.t === 'string' ? d.t : '',
        status,
        category,
        ms: typeof d.ms === 'number' && Number.isFinite(d.ms) ? Math.round(d.ms) : null,
        imageBytes: Number(d.up_parts?.images) || 0,
        upBytes: Number(d.up_bytes) || 0,
      })
    }
  }
  return { counts, recent }
}

function readProviderRoutingStatus(providersFile, routes, port, readyProviders) {
  let list
  try {
    const parsed = JSON.parse(readFileSync(providersFile, 'utf8'))
    list = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.providers) ? parsed.providers : Object.values(parsed || {})
  } catch { /* Provider configuration may be unavailable in a standalone host. */ }
  const providers = routes.map(({ id, path, target }) => {
    const item = list?.find(p => p?.id === id)
    const expected = 'http://127.0.0.1:' + port + path
    let routedToRelay = list ? false : null
    if (item) {
      try {
        const url = new URL(item.responses || item.baseURL || item.url)
        const base = url.origin + url.pathname.replace(/\/+$/, '')
        routedToRelay = !url.search && !url.hash && !url.username && !url.password && base === expected
      } catch { /* No valid Responses endpoint. */ }
    }
    const loaded = readyProviders.includes(id)
    return { id, expected, configured: Boolean(item), routedToRelay, upstreamReady: Boolean(target), loaded }
  })
  const present = providers.filter(p => p.configured)
  return {
    providers,
    routedToRelay: !list ? null : present.length > 0 && present.every(p => p.routedToRelay && p.upstreamReady && p.loaded),
  }
}

export function buildSnapshot({
  relayStatus,
  recentEvents = [],
  config,
  stateFile = join(homedir(), '.config', 'magpie', 'pirten-continuation', 'request-counts.json'),
  mediaCacheDir = join(homedir(), '.config', 'magpie', 'pirten-continuation', 'media'),
  usageFile = join(homedir(), '.config', 'magpie', 'usage.jsonl'),
  providersFile = join(homedir(), '.config', 'magpie', 'providers.json'),
  relayReused = false,
}) {
  const port = relayStatus?.port ?? config.port ?? 18886
  const routes = providerRoutes({ upstreamBase: 'https://free.pirten.com/v1', ...config }, port)
  const ids = routes.map(r => r.id)
  const invalidProviders = config.providerIds === undefined ? 0 : Array.isArray(config.providerIds)
    ? config.providerIds.length - ids.length : 1
  // A still-running host can be older than the plugin that produced this page.
  const readyProviders = !relayStatus?.ready ? [] : Array.isArray(relayStatus.readyProviders)
    ? relayStatus.readyProviders : relayReused ? ['pirten'] : ids
  const routing = readProviderRoutingStatus(providersFile, routes, port, readyProviders)
  const rules = config.ruleCounts ?? createRedactor(config).config
  return {
    service: 'magpie-pirten-continuation',
    generatedAt: new Date().toISOString(),
    relayReused,
    config: {
      enabled: config.enabled !== false,
      providerIds: ids,
      termCount: rules.termCount,
      patternCount: rules.patternCount,
      invalidTerms: rules.invalidTerms,
      invalidPatterns: rules.invalidPatterns,
      invalidProviders,
      invalidUpstreams: invalidUpstreams(config, routes),
      redactSecrets: config.redactSecrets !== false,
      maxRetainedTurns: config.maxRetainedTurns ?? 14,
      port: relayStatus?.port ?? config.port ?? 18886,
      visionMode: config.visionMode ?? 'cache',
    },
    routing,
    relay: {
      version: /^\d+\.\d+\.\d+$/.test(relayStatus?.version) ? relayStatus.version : null,
      ready: Boolean(relayStatus?.ready),
      port: relayStatus?.port ?? config.port ?? 18886,
      requests: Number(relayStatus?.requests) || 0,
      redactionHits: Number(relayStatus?.redactionHits) || 0,
      redactedRequests: Number(relayStatus?.redactedRequests) || 0,
      attempts: Number(relayStatus?.attempts) || 0,
      limitsDetected: Number(relayStatus?.limitsDetected) || 0,
      retries: Number(relayStatus?.retries) || 0,
      retrySucceeded: Number(relayStatus?.retrySucceeded) || 0,
      retryFailed: Number(relayStatus?.retryFailed) || 0,
      retryCancelled: Number(relayStatus?.retryCancelled) || 0,
      summaryMode: relayStatus?.summaryMode ?? 'off',
      localSummaries: Number(relayStatus?.localSummaries) || 0,
      nativeCompactions: Number(relayStatus?.nativeCompactions) || 0,
      summaryCacheHits: Number(relayStatus?.summaryCacheHits) || 0,
      continued: Number(relayStatus?.continued) || 0,
      active: Number(relayStatus?.active) || 0,
      cancelled: Number(relayStatus?.cancelled) || 0,
      failed: Number(relayStatus?.failed) || 0,
      timeouts: Number(relayStatus?.timeouts) || 0,
      sessions: Number(relayStatus?.sessions) || 0,
      imagesConverted: Number(relayStatus?.imagesConverted) || 0,
      imagesCacheHits: Number(relayStatus?.imagesCacheHits) || 0,
      imagesFailed: Number(relayStatus?.imagesFailed) || 0,
      imagesSkipped: Number(relayStatus?.imagesSkipped) || 0,
    },
    sessions: readSessionsSummary(stateFile),
    mediaCache: readMediaCacheSummary(mediaCacheDir),
    recentRelayEvents: recentEvents.filter(e => ids.includes(e.provider ?? 'pirten')).slice(0, 15),
    usage: readUsageSummary(usageFile, ids),
  }
}

export function writeDataScriptAtomic(filePath, snapshot) {
  mkdirSync(dirname(filePath), { recursive: true, mode: 0o755 })
  const safeJson = JSON.stringify(snapshot).replace(/</g, '\\u003c').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029')
  const payload = `globalThis.__PIRTEN_CONT_DATA__ = ${safeJson};\n`
  const tmpPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`
  let fd
  try {
    fd = openSync(tmpPath, 'wx', 0o644)
    writeFileSync(fd, payload, 'utf8')
    fsyncSync(fd)
    closeSync(fd)
    fd = undefined
    renameSync(tmpPath, filePath)
  } finally {
    if (fd !== undefined) closeSync(fd)
    try { if (existsSync(tmpPath)) unlinkSync(tmpPath) } catch {}
  }
}
