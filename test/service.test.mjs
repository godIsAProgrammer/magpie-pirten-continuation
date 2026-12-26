import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

// Load the actual plugin factory in a separate host, including its own page/data.js.
async function fixture(t) {
  const home = await mkdtemp(join(tmpdir(), 'pirten-service-'))
  const stateFile = join(home, 'sessions.json')
  const server = createServer((_req, res) => res.writeHead(404).end())
  let child, log = ''
  t.after(async () => {
    if (child && child.exitCode === null && !child.signalCode) {
      const exit = once(child, 'exit')
      child.kill()
      await exit
    }
    if (server.listening) server.close()
    server.closeAllConnections()
    await rm(home, { recursive: true, force: true })
  })
  for (const path of ['service.mjs', 'lib', 'pirten-continuation.middleware.js', 'package.json']) {
    await cp(new URL('../' + path, import.meta.url), join(home, path), { recursive: true })
  }
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const port = server.address().port
  const config = { port, stateFile, upstreamBase: 'http://127.0.0.1:1/v1', summaryMode: 'local' }
  return {
    stateFile, server, port,
    release: () => new Promise(resolve => { server.close(resolve); server.closeAllConnections() }),
    async start() {
      const script = 'import { PirtenContinuation } from "./service.mjs"; await PirtenContinuation({}, ' +
        JSON.stringify(config) + '); console.log("loaded"); setInterval(() => {}, 60000)'
      child = spawn(process.env.MAGPIE_BUN || process.execPath, ['--input-type=module', '-e', script], {
        cwd: home, env: { HOME: home, PATH: process.env.PATH }, stdio: ['ignore', 'pipe', 'pipe'],
      })
      for (const pipe of [child.stdout, child.stderr]) pipe.on('data', chunk => { log += chunk })
      for (let i = 0; i < 180 && child.exitCode === null; i++) {
        if (log.includes('loaded')) return log
        await delay(50)
      }
      assert.fail('plugin host did not load: ' + log)
    },
    async ready() {
      for (let i = 0; i < 120; i++) {
        const h = await fetch('http://127.0.0.1:' + port + '/health', { signal: AbortSignal.timeout(500) })
          .then(r => r.json()).catch(() => null)
        if (h?.ready && h.summaryMode === 'local') return h
        await delay(50)
      }
      assert.fail('no local relay: ' + log)
    },
  }
}

test('hot reload waits for a live owner to release its lock and then its port', async t => {
  const f = await fixture(t)
  const lock = f.stateFile + '.lock'
  const owner = JSON.stringify({ pid: process.pid, token: 'previous-host' })
  await writeFile(lock, owner)
  const loading = f.start()
  await delay(300)
  assert.equal(await readFile(lock, 'utf8'), owner)
  await rm(lock)
  await delay(550)
  await f.release()
  assert.doesNotMatch(await loading, /relay warning/)
  assert.equal((await f.ready()).port, f.port)
})

test('a reused relay that shuts down after the initial probe is replaced', async t => {
  const f = await fixture(t)
  const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url)))
  f.server.removeAllListeners('request')
  f.server.on('request', (_req, res) => res.end(JSON.stringify({ service: pkg.name, ready: true, port: f.port })))
  assert.doesNotMatch(await f.start(), /relay warning/)
  await f.release()
  assert.equal((await f.ready()).version, pkg.version)
})

test('an invalid state is preserved and reported without waiting for a handoff', async t => {
  const f = await fixture(t)
  await f.release()
  await writeFile(f.stateFile, '{}')
  const start = Date.now()
  assert.match(await f.start(), /invalid relay state/)
  assert.ok(Date.now() - start < 2500)
  assert.equal(await readFile(f.stateFile, 'utf8'), '{}')
  await assert.rejects(readFile(f.stateFile + '.lock'), { code: 'ENOENT' })
})

test('a persistent port conflict stops at eight probes and releases each temporary lock', async t => {
  const f = await fixture(t)
  let probes = 0
  f.server.on('request', () => { probes++ })
  assert.match(await f.start(), /relay warning/)
  assert.equal(probes, 8)
  assert.equal(f.server.listening, true)
  await assert.rejects(readFile(f.stateFile + '.lock'), { code: 'ENOENT' })
})
