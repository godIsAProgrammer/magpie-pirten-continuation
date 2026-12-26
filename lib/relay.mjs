/** Local transport companion for the Magpie history-folding middleware.
 * Adapted from the pseudo-session relay design in dsh-passthrough-compact (MIT).
 * Session state on disk contains no prompts, summaries or original identifiers.
 */
import pkg from '../package.json' with { type: 'json' }
import { streamMonitor } from './stream.mjs'
import { probeResponse } from './probe.mjs'
import { isMagpieCheckpoint, checkpointReply, checkpointStream } from './native.mjs'
import { createSummaryCache } from './summary.mjs'
import { canStartSession, createRedactor } from '../pirten-continuation.middleware.js'
import http from 'node:http'
import { createHash, randomUUID } from 'node:crypto'
import { chmodSync, closeSync, existsSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { homedir } from 'node:os'
import { Readable, PassThrough } from 'node:stream'
import { pipeline } from 'node:stream/promises'

export const SESSION_HEADERS = Object.freeze([
  'session_id', 'session-id', 'x-session-id', 'x-session-affinity',
  'x-deepseek-harness-session-id', 'x-opencode-session', 'x-client-request-id',
])
const HOP_HEADERS = new Set(['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'te', 'trailer', 'transfer-encoding', 'upgrade', 'host', 'content-length'])
const MAX_SESSIONS = 1024
const MAX_INFLIGHT = 32
const object = value => Boolean(value && typeof value === 'object' && !Array.isArray(value))
const fail = (status, message) => Object.assign(new Error(message), { status })
const nonempty = value => typeof value === 'string' && value.trim().length > 0

function normalizedOptions(raw) {
  let upstream
  try { upstream = new URL(raw.upstreamBase) } catch { throw new Error('upstreamBase must be an absolute http(s) URL') }
  if (!['http:', 'https:'].includes(upstream.protocol) || upstream.username || upstream.password || upstream.search || upstream.hash) {
    throw new Error('upstreamBase must use http(s) without credentials, query or fragment')
  }
  const integer = (name, fallback, min, max = Number.MAX_SAFE_INTEGER) => {
    const n = raw[name] === undefined ? fallback : Number(raw[name])
    if (!Number.isSafeInteger(n) || n < min || n > max) throw new Error(`${name} is outside its supported range`)
    return n
  }
  let basePath = upstream.pathname.replace(/\/+$/, '')
  if (basePath.endsWith('/responses')) basePath = basePath.slice(0, -'/responses'.length)
  upstream.pathname = `${basePath || '/v1'}/responses`
  const rawStateFile = raw.stateFile === undefined
    ? join(homedir(), '.config', 'magpie', 'pirten-continuation', 'sessions.json')
    : raw.stateFile
  if (typeof rawStateFile !== 'string' || !rawStateFile.trim()) {
    throw new Error('stateFile must be a non-empty path')
  }
  return {
    target: upstream.href,
    summaryMode: raw.summaryMode ?? 'local',
    maxRetainedTurns: integer('maxRetainedTurns', 14, 1, 98),
    port: integer('port', 18886, 0, 65535),
    rotateEvery: integer('rotateEvery', 90, 1, 99),
    timeoutMs: integer('timeoutMs', 300000, 1),
    maxBodyBytes: integer('maxBodyBytes', 64 * 1024 * 1024, 1),
    maxInflight: integer('maxInflight', MAX_INFLIGHT, 1, 1024),
    stateFile: resolve(rawStateFile),
  }
}

function validateState(state) {
  if (!object(state) || state.version !== 1 || !object(state.sessions)) throw new Error('invalid relay state')
  for (const [key, row] of Object.entries(state.sessions)) {
    if (!/^[a-f0-9]{64}$/.test(key) || !object(row) || !/^[a-f0-9-]{36}$/.test(row.alias)
      || !Number.isSafeInteger(row.count) || row.count < 0 || Object.keys(row).some(k => !['alias', 'count'].includes(k))) {
      throw new Error('invalid relay session state')
    }
  }
  return state
}

function atomicSave(file, state) {
  const temp = `${file}.${process.pid}.${randomUUID()}.tmp`
  let fd
  try {
    fd = openSync(temp, 'wx', 0o600)
    writeFileSync(fd, JSON.stringify(state), 'utf8')
    fsyncSync(fd)
    closeSync(fd)
    fd = undefined
    renameSync(temp, file)
    // Flush the rename on filesystems that support syncing directories.
    let directory
    try { directory = openSync(dirname(file), 'r'); fsyncSync(directory) } catch { /* best effort on unsupported filesystems */ }
    finally { if (directory !== undefined) closeSync(directory) }
  } finally {
    if (fd !== undefined) closeSync(fd)
    try { if (existsSync(temp)) unlinkSync(temp) } catch { /* preserve original failure */ }
  }
}

function ensurePrivateDir(dir) {
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const info = lstatSync(dir)
  if (!info.isDirectory() || info.isSymbolicLink()) throw new Error('relay state directory must be a real directory')
  if (typeof process.getuid === 'function' && info.uid === process.getuid() && (info.mode & 0o077) !== 0) {
    chmodSync(dir, 0o700)
  }
}

// Only a live owner or a handoff race warrants trying again during hot reload.
const lockBusy = message => Object.assign(new Error(message), { code: 'ERR_RELAY_LOCKED' })

function lockState(file) {
  ensurePrivateDir(dirname(file))
  const lock = `${file}.lock`
  const token = randomUUID()
  let fd
  try { fd = openSync(lock, 'wx', 0o600) } catch (error) {
    if (error.code !== 'EEXIST') throw error
    // Serialize stale-lock reclamation via an exclusive guard file to avoid TOCTOU races.
    const reclaim = `${lock}.reclaim`
    let reclaimFd
    try {
      reclaimFd = openSync(reclaim, 'wx', 0o600)
    } catch (err) {
      if (err.code !== 'EEXIST') throw err
      throw lockBusy('relay state lock is already held or being reclaimed')
    }
    try {
      const before = lstatSync(lock)
      if (!before.isFile() || before.isSymbolicLink()) throw new Error('relay state lock must be a regular file')
      let record
      const contents = readFileSync(lock, 'utf8')
      try { record = JSON.parse(contents) } catch { throw new Error('relay state lock is unreadable; inspect it before removing it') }
      if (!Number.isSafeInteger(record.pid) || record.pid < 1) throw new Error('relay state lock has an invalid owner')
      try { process.kill(record.pid, 0); throw lockBusy('relay state is already in use') } catch (owned) {
        if (owned.code !== 'ESRCH') throw owned
      }
      const after = lstatSync(lock)
      if (!after.isFile() || after.isSymbolicLink() || before.ino !== after.ino || before.mtimeMs !== after.mtimeMs) {
        throw lockBusy('relay state lock changed; retry starting the relay')
      }
      unlinkSync(lock)
      fd = openSync(lock, 'wx', 0o600)
    } catch (err) {
      if (err.code === 'ENOENT' || err.code === 'EEXIST') throw lockBusy('relay state lock changed; retry starting the relay')
      throw err
    } finally {
      closeSync(reclaimFd)
      try { unlinkSync(reclaim) } catch {}
    }
  }
  try { writeFileSync(fd, JSON.stringify({ pid: process.pid, token })); fsyncSync(fd) }
  catch (error) { try { unlinkSync(lock) } catch {} throw error }
  finally { closeSync(fd) }
  return () => {
    try {
      const info = lstatSync(lock)
      if (info.isFile() && !info.isSymbolicLink() && JSON.parse(readFileSync(lock, 'utf8')).token === token) unlinkSync(lock)
    } catch { /* a missing lock requires no cleanup */ }
  }
}

function requestHeaders(input) {
  const connection = String(input.connection ?? '').split(',').map(s => s.trim().toLowerCase())
  const result = {}
  for (const [key, value] of Object.entries(input)) {
    if (value === undefined || HOP_HEADERS.has(key) || connection.includes(key)) continue
    result[key] = Array.isArray(value) ? value.join(', ') : value
  }
  result['accept-encoding'] = 'identity'
  return result
}

function responseHeaders(headers) {
  const connection = String(headers.get('connection') ?? '').split(',').map(s => s.trim().toLowerCase())
  const result = {}
  headers.forEach((value, key) => {
    // fetch returns a decoded stream even when the vendor left an encoding header.
    if (key === 'set-cookie') return
    if (!HOP_HEADERS.has(key) && key !== 'content-encoding' && !connection.includes(key)) result[key] = value
  })
  const cookies = typeof headers.getSetCookie === 'function' ? headers.getSetCookie() : []
  if (cookies.length) result['set-cookie'] = cookies
  else if (headers.get('set-cookie')) result['set-cookie'] = headers.get('set-cookie')
  return result
}

async function readBody(req, maxBytes) {
  const chunks = []
  let bytes = 0
  for await (const chunk of req) {
    bytes += chunk.length
    if (bytes > maxBytes) throw fail(413, 'request body exceeds relay limit')
    chunks.push(chunk)
  }
  return Buffer.concat(chunks)
}

function identity(headers, body) {
  // x-client-request-id can be unique to a request; prefer actual session fields.
  for (const key of SESSION_HEADERS.slice(0, -1)) if (nonempty(headers[key])) return { value: headers[key], usedClientRequestId: false }
  if (nonempty(body.prompt_cache_key)) return { value: body.prompt_cache_key, usedClientRequestId: false }
  if (nonempty(headers['x-client-request-id'])) return { value: headers['x-client-request-id'], usedClientRequestId: true }
  return { value: '', usedClientRequestId: false }
}

// Bun's node:http adapter can miss a client disconnect after the request
// body has been read. The native request signal remains live until the reply ends.
function bunHandler(handle) {
  return request => new Promise(resolveResponse => {
    const url = new URL(request.url)
    const req = {
      url: url.pathname + url.search, method: request.method,
      headers: Object.fromEntries(request.headers), signal: request.signal,
      body: request.body ?? [],
    }
    const res = new PassThrough()
    res.writeHead = (status, values) => {
      const headers = new Headers()
      for (const [key, value] of Object.entries(values)) {
        if (Array.isArray(value)) for (const item of value) headers.append(key, item)
        else headers.set(key, value)
      }
      const body = [204, 205, 304].includes(status) ? null : Readable.toWeb(res)
      resolveResponse(new Response(body, { status, headers }))
      res.headersSent = true
    }
    handle(req, res)
  })
}

export function createRelay(rawOptions = {}) {
  const options = normalizedOptions(rawOptions)
  if (!['off', 'local'].includes(options.summaryMode)) throw Error('Unknown summaryMode')
  const prepare = createSummaryCache(options)
  const redact = createRedactor(rawOptions)
  const mediaConverter = rawOptions.mediaConverter ?? null
  if (mediaConverter !== null && (!object(mediaConverter) || typeof mediaConverter.convertBody !== 'function')) {
    throw new TypeError('mediaConverter must expose a convertBody(body, options) function')
  }
  const onEvent = typeof rawOptions.onEvent === 'function' ? rawOptions.onEvent : null
  const recentEvents = []
  const status = {
    version: pkg.version,
    service: 'magpie-pirten-continuation',
    ready: false,
    port: options.port,
    requests: 0,
    attempts: 0,
    rotations: 0,
    retries: 0,
    sessionContextRetries: 0,
    summaryMode: options.summaryMode,
    localSummaries: 0,
    nativeCompactions: 0,
    summaryCacheHits: 0,
    continued: 0,
    active: 0,
    cancelled: 0,
    failed: 0,
    timeouts: 0,
    sessions: 0,
    imagesConverted: 0,
    imagesCacheHits: 0,
    imagesFailed: 0,
    imagesSkipped: 0,
  }
  const recordEvent = (entry) => {
    recentEvents.unshift(entry)
    if (recentEvents.length > 30) recentEvents.length = 30
    if (onEvent) {
      try { onEvent(entry) } catch { /* observer must not break proxying */ }
    }
  }
  const inflight = new Set()
  const activeTasks = new Set()
  let state, unlock, started = false, closing = false

  function reserve(key, forceRotation, previousAlias = null) {
    const old = state.sessions[key]
    // If another concurrent request already rotated past previousAlias, reuse the newer alias.
    const alreadyRotated = Boolean(forceRotation && previousAlias && old && old.alias !== previousAlias)
    const rotated = !alreadyRotated && Boolean(old && (forceRotation || old.count >= options.rotateEvery))
    const row = !old || rotated ? { alias: randomUUID(), count: 1 } : { alias: old.alias, count: old.count + 1 }
    const nextSessions = { ...state.sessions }
    delete nextSessions[key]
    nextSessions[key] = row
    const keys = Object.keys(nextSessions)
    if (keys.length > MAX_SESSIONS) {
      for (let i = 0; i < keys.length - MAX_SESSIONS; i++) delete nextSessions[keys[i]]
    }
    const next = { version: 1, sessions: nextSessions }
    // Commit a request reservation before forwarding it, including parallel calls.
    atomicSave(options.stateFile, next)
    state = next
    status.sessions = Object.keys(state.sessions).length
    if (rotated) status.rotations++
    return { alias: row.alias, rotated }
  }

  function handle(req, res) {
    const task = (async () => {
    let controller, timeout
    let clientAborted = false
    let timedOut = false
    const startedAt = Date.now()
    let upstreamInterrupted = false
    let reqRotated = false
    let reqRetried = false
    let summary, recovery, trigger
    let reqImagesConverted = 0
    let reqImagesFailed = 0
    const finish = (code, category) => {
      if (category === 'cancelled') status.cancelled++
      else if (category !== 'ok') status.failed++
      if (category === 'timeout') status.timeouts++
      if (req.method !== 'POST' || !(req.url ?? '').startsWith('/v1/responses')) return
      recordEvent({
        time: new Date().toISOString(), status: code, category,
        rotated: reqRotated, retried: reqRetried,
        trigger,
        summarySource: trigger === 'checkpoint' ? 'native' :
          summary ? 'local' : recovery?.reused ? 'cache' : undefined,
        beforeBytes: summary?.before, afterBytes: summary?.after,
        imagesConverted: reqImagesConverted, imagesFailed: reqImagesFailed,
        ms: Date.now() - startedAt,
      })
    }
    const json = (code, value) => { res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store' }); res.end(JSON.stringify(value)) }
    try {
      if (req.headers.origin) throw fail(403, 'browser-origin requests are not accepted')
      let url
      try { url = new URL(req.url ?? '/', 'http://127.0.0.1') } catch { throw fail(400, 'invalid request URL') }
      if (req.method === 'GET' && url.pathname === '/health') { json(200, { ...status, recentEvents: recentEvents.slice(0, 15) }); return }
      if (req.method !== 'POST' || url.pathname !== '/v1/responses') throw fail(404, 'endpoint not found')
      if (!status.ready || closing) throw fail(503, 'relay is not ready')
      if (!nonempty(req.headers.authorization)) throw fail(401, 'Authorization header required')
      if (inflight.size >= options.maxInflight) throw fail(503, 'relay concurrency limit reached')
      controller = new AbortController()
      timeout = setTimeout(() => { timedOut = true; controller.abort() }, options.timeoutMs)
      inflight.add(controller)
      status.active++
      const cancel = () => {
        if (upstreamInterrupted || controller.signal.aborted) return
        clientAborted = true
        controller.abort()
      }
      if (useBun) {
        if (req.signal.aborted) cancel()
        else req.signal.addEventListener('abort', cancel, { once: true })
      } else req.once('aborted', cancel)
      res.once('close', () => { if (!res.writableFinished) cancel() })
      const bytes = await readBody(useBun ? req.body : req, options.maxBodyBytes)
      let body
      try { body = JSON.parse(bytes.toString('utf8')) } catch { throw fail(400, 'request body must be valid JSON') }
      if (!object(body)) throw fail(400, 'request body must be a JSON object')
      if (body.previous_response_id || body.conversation) throw fail(409, 'relay requires complete input history without previous_response_id or conversation')
      if (!Array.isArray(body.input) && typeof body.input !== 'string') throw fail(400, 'complete input history is required')
      // Only the pirten provider routes here. Local checkpoints do not
      // need session state, media handling or a call to the upstream.
      if (options.summaryMode === 'local' && isMagpieCheckpoint(body)) {
        trigger = 'checkpoint'
        status.requests++
        if (req.headers['x-magpie-caller-elsewhere']) throw fail(403, 'local compaction only')
        const reply = checkpointReply(redact(body))
        if (!reply) throw fail(400, 'no visible history to summarize')
        if (body.stream) {
          res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' })
          res.end(checkpointStream(reply))
        } else json(200, reply)
        status.nativeCompactions++
        finish(200, 'ok')
        return
      }
      const headers = requestHeaders(req.headers)
      const idInfo = identity(headers, body)
      if (!idInfo.value) throw fail(409, 'a stable session header or prompt_cache_key is required')
      const key = createHash('sha256').update(idInfo.value).digest('hex')
      let effectiveBody = body
      if (mediaConverter) {
        const mediaResult = await mediaConverter.convertBody(body, { signal: controller.signal })
        status.imagesConverted += Number(mediaResult?.converted) || 0
        status.imagesCacheHits += Number(mediaResult?.cacheHits) || 0
        status.imagesFailed += Number(mediaResult?.failed) || 0
        status.imagesSkipped += Number(mediaResult?.skipped) || 0
        reqImagesConverted = Number(mediaResult?.converted) || 0
        reqImagesFailed = Number(mediaResult?.failed) || 0
        if (mediaResult?.changed) {
          effectiveBody = mediaResult.body
        }
      }
      // Also cover direct relay calls, converted attachments and skipped middleware.
      effectiveBody = redact(effectiveBody)
      recovery = prepare(effectiveBody, key, req.headers.authorization)
      if (recovery?.reused) {
        status.summaryCacheHits++
        effectiveBody = { ...effectiveBody, input: recovery.history }
      }
      const rewriteCacheKey = nonempty(effectiveBody.prompt_cache_key)
      status.requests++
      let lastAlias = null
      for (let attempt = 0; attempt < 2; attempt++) {
        controller.signal.throwIfAborted()
        const restart = trigger === 'session_context' || trigger === 'session_100'
        const reservation = reserve(key, restart, lastAlias)
        const alias = reservation.alias
        lastAlias = alias
        if (reservation.rotated) reqRotated = true
        const outgoingHeaders = { ...headers, session_id: alias, 'x-session-id': alias }
        for (const name of SESSION_HEADERS) {
          if (name === 'x-client-request-id' && !idInfo.usedClientRequestId) continue
          if (Object.hasOwn(headers, name)) outgoingHeaders[name] = alias
        }
        const outgoing = rewriteCacheKey
          ? Buffer.from(JSON.stringify({ ...effectiveBody, prompt_cache_key: alias }))
          : (effectiveBody === body ? bytes : Buffer.from(JSON.stringify(effectiveBody)))
        status.attempts++
        const target = new URL(options.target)
        target.search = url.search
        // Bun may silently resend a POST when a pooled socket breaks, even
        // after delivering a delta. Only the relay may decide to retry.
        const response = await fetch(target, {
          method: 'POST', headers: outgoingHeaders, body: outgoing, redirect: 'manual',
          signal: controller.signal, keepalive: false,
        })
        const canRecover = attempt === 0 && options.summaryMode === 'local'
        const probe = await probeResponse(response, canRecover)
        const cumulative = attempt === 0 && response.status === 400 && probe?.reason === 'session_100'
        const sessionContext = canRecover && [200, 400].includes(response.status) &&
          probe?.reason === 'session_context' && canStartSession(effectiveBody.input)
        if (cumulative) trigger = 'session_100'
        if (sessionContext || (canRecover && recovery && ['context', 'turns'].includes(probe?.reason))) {
          trigger = probe.reason
          controller.signal.throwIfAborted()
          summary = recovery?.compress(trigger)
          if (summary) {
            status.localSummaries++
            effectiveBody = { ...effectiveBody, input: summary.input }
          }
        }
        // A checkpoint may have already reduced the input to a single turn.
        // Only an explicit new-session rejection allows an unchanged replay.
        if (attempt === 0 && (cumulative || sessionContext || summary)) {
          controller.signal.throwIfAborted()
          await probe.cancel()
          if (sessionContext) status.sessionContextRetries++
          status.retries++
          reqRetried = true
          continue
        }
        let category = probe?.reason || (response.ok ? 'ok' : response.status === 403 ? 'no_subscription' :
          response.status === 504 ? 'timeout' : 'other_err')
        const continuation = Boolean(summary) || trigger === 'session_context'
        res.writeHead(response.status, responseHeaders(response.headers))
        res.flushHeaders?.()
        if (response.body) {
          // Observe a failed read before pipeline tears down the client socket.
          // Bun can emit downstream close before Readable.fromWeb emits error.
          async function* upstreamBody() {
            try {
              yield* (probe ? probe.replay() : response.body)
            } catch (error) {
              if (!controller.signal.aborted && !res.destroyed) upstreamInterrupted = true
              throw error
            }
          }
          const source = Readable.from(upstreamBody(), { objectMode: false })
          const streaming = response.headers.get('content-type')?.toLowerCase().includes('text/event-stream') ?? false
          if (response.ok) {
            const monitor = streamMonitor({ streaming, requireCompletion: continuation })
            await pipeline(source, monitor.transform, res, { signal: controller.signal })
            if (category !== 'sensitive_blocked') category = monitor.result()
          } else await pipeline(source, res, { signal: controller.signal })
        } else {
          res.end()
          if (response.ok && continuation) category = 'unconfirmed'
        }
        if (category === 'ok' && continuation) {
          summary?.commit()
          status.continued++
        }
        finish(response.status, category)
        return
      }
    } catch (error) {
      const isClientCancel = clientAborted && !timedOut && !upstreamInterrupted && !error.status
      const code = isClientCancel ? 499 : (error.status ?? (timedOut ? 504 : 502))
      finish(code, isClientCancel ? 'cancelled' : code === 504 ? 'timeout' :
        upstreamInterrupted ? 'interrupted' : 'other_err')
      if (!res.headersSent && !res.destroyed) {
        json(code, { error: { message: error.status ? error.message : isClientCancel ? 'request cancelled by client' : code === 504 ? 'relay request timed out or was cancelled' : 'relay could not forward request' } })
      } else if (!res.destroyed) res.destroy()
    } finally {
      clearTimeout(timeout)
      if (controller) { inflight.delete(controller); status.active-- }
    }
    })()
    activeTasks.add(task)
    task.finally(() => activeTasks.delete(task))
  }
  const useBun = typeof Bun !== 'undefined'
  let server
  if (!useBun) {
    server = http.createServer(handle)
    server.headersTimeout = Math.min(30000, options.timeoutMs)
    server.requestTimeout = options.timeoutMs
  }
  async function listen() {
    if (useBun) {
      server = Bun.serve({
        hostname: '127.0.0.1', port: options.port, development: false,
        // The relay owns the overall timeout, including long model pauses.
        maxRequestBodySize: options.maxBodyBytes, idleTimeout: 0,
        fetch: bunHandler(handle),
      })
      return { address: '127.0.0.1', family: 'IPv4', port: server.port }
    }
    return new Promise((resolveListen, rejectListen) => {
      const error = value => { server.off('listening', listening); rejectListen(value) }
      const listening = () => { server.off('error', error); resolveListen(server.address()) }
      server.once('error', error); server.once('listening', listening); server.listen(options.port, '127.0.0.1')
    })
  }
  async function stop() {
    if (useBun) await server?.stop(true)
    else if (server.listening) await new Promise(resolveClose => { server.close(resolveClose); server.closeAllConnections?.() })
  }

  return {
    status, stateFile: options.stateFile, get server() { return server },
    async start() {
      if (started) throw new Error('relay has already been started')
      if (closing) throw new Error('relay is closing')
      started = true
      try {
        unlock = lockState(options.stateFile)
        state = existsSync(options.stateFile) ? validateState(JSON.parse(readFileSync(options.stateFile, 'utf8'))) : { version: 1, sessions: {} }
        status.sessions = Object.keys(state.sessions).length
        const address = await listen()
        if (closing) {
          await stop()
          throw new Error('relay closed during startup')
        }
        status.ready = true
        status.port = address.port
        return address
      } catch (error) { unlock?.(); unlock = undefined; throw error }
    },
    async close() {
      closing = true
      status.ready = false
      for (const controller of inflight) controller.abort()
      await stop()
      if (activeTasks.size > 0) {
        let grace
        await Promise.race([
          Promise.allSettled(Array.from(activeTasks)),
          new Promise(r => { grace = setTimeout(r, 3000) }),
        ])
        clearTimeout(grace)
      }
      unlock?.(); unlock = undefined
    },
  }
}
