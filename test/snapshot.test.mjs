import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildSnapshot, writeDataScriptAtomic } from '../lib/status-snapshot.mjs'

test('buildSnapshot redacts secrets, full hashes, aliases, and raw session IDs', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pirten-snap-'))
  try {
    const stateFile = join(dir, 'sessions.json')
    const mediaDir = join(dir, 'media')
    const usageFile = join(dir, 'usage.jsonl')
    const providersFile = join(dir, 'providers.json')
    const fullHash = 'a'.repeat(64)
    const alias = '11111111-2222-3333-4444-555555555555'
    await writeFile(stateFile, JSON.stringify({
      version: 2,
      sessions: { [fullHash]: { alias, count: 85 } },
    }))
    const { mkdir } = await import('node:fs/promises')
    await mkdir(mediaDir, { recursive: true })
    await writeFile(join(mediaDir, `${'b'.repeat(64)}.mp4`), Buffer.alloc(2048))
    await writeFile(join(mediaDir, `${'c'.repeat(64)}.mp3`), Buffer.alloc(1024))
    await writeFile(usageFile, [
      JSON.stringify({ provider: 'pirten', status: 400, err: 'pirten: 当前会话上下文已接近 250K 上限，请直接新开一个会话继续' }),
      JSON.stringify({ provider: 'pirten', t: '2026-12-25T12:44:20+08:00', status: 400, err: 'Pirten: 本站只收文本', session: 'raw-session-secret', up_parts: { images: 407124 }, ms: 120 }),
      JSON.stringify({ provider: 'pirten', t: '2026-12-25T12:55:46+08:00', status: 200, session: 'raw-session-2', up_parts: { images: 1308327 }, ms: 2500 }),
      JSON.stringify({ provider: 'pirten', status: 400, err: '疑似真实密钥或敏感违规内容 secret-detail' }),
      JSON.stringify({ provider: 'pirten-2', status: 400, err: '疑似真实密钥或敏感违规内容' }),
      JSON.stringify({ provider: 'other', t: '2026-12-25T12:56:00+08:00', status: 500, err: 'should ignore' }),
    ].join('\n'))
    await writeFile(providersFile, JSON.stringify({
      providers: [{ id: 'pirten', key: 'sk-SUPERSECRETKEY', responses: 'http://127.0.0.1:18886/v1' }],
    }))
    const snap = buildSnapshot({
      relayStatus: { version: '1.2.3', ready: true, port: 18886, requests: 12, nativeCompactions: 2, retries: 1 },
      recentEvents: [{ time: '2026-12-25T12:55:46Z', status: 200, category: 'ok', retried: false, imagesConverted: 1, imagesFailed: 0, ms: 50 }],
      config: { providerIds: ['pirten'], redactTerms: ['private-rule'], maxRetainedTurns: 14, port: 18886, visionMode: 'cache' },
      stateFile, mediaCacheDir: mediaDir, usageFile, providersFile,
    })
    const serialized = JSON.stringify(snap)
    assert.equal(serialized.includes(fullHash), false)
    assert.equal(serialized.includes(alias), false)
    assert.equal(serialized.includes('sk-SUPERSECRETKEY'), false)
    assert.equal(serialized.includes('raw-session-secret'), false)
    assert.equal(snap.routing.routedToRelay, true)
    assert.equal(snap.sessions.maxCount, 85)
    assert.equal(snap.sessions.items[0].idShort, 'aaaaaaaa')
    assert.deepEqual(snap.sessions.items[0], { idShort: 'aaaaaaaa', count: 85 })
    assert.equal(snap.usage.counts.total, 4)
    assert.equal(snap.usage.counts.sensitiveBlocked, 1)
    assert.equal(snap.usage.recent[0].category, 'sensitive_blocked')
    assert.equal(snap.config.redactSecrets, true)
    assert.doesNotMatch(serialized, /private-rule|secret-detail/)
    assert.equal(snap.usage.counts.sessionContext, 1)
    assert.equal(snap.usage.recent.at(-1).category, 'session_context')
    assert.equal(snap.relay.version, '1.2.3')
    assert.equal(snap.relay.retries, 1)
    assert.doesNotMatch(serialized, /250K/)
    assert.equal(snap.usage.counts.imageBlocked, 1)
    assert.equal(snap.usage.counts.ok, 1)
    assert.equal(snap.mediaCache.count, 2)
    assert.equal(snap.mediaCache.totalKB, 3)
    assert.equal(snap.relay.cancelled, 0)
    assert.equal(snap.relay.nativeCompactions, 2)

    const dataPath = join(dir, 'page', 'data.js')
    writeDataScriptAtomic(dataPath, { ...snap, note: '</script><script>alert(1)</script>' })
    const raw = await readFile(dataPath, 'utf8')
    assert.equal(raw.includes('</script>'), false)
    assert.match(raw, /\\u003c\/script>/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('usage errors share the relay classifier without counting quotations or incompatible codes', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'pirten-errors-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const usageFile = join(dir, 'usage.jsonl')
  const cumulative = 'Pirten: 本会话累计调用已达 100 次上限，请新开会话继续'
  const rows = [
    [400, cumulative],
    [400, 'pirten: 当前会话已达 100 轮上限，请新开会话继续'],
    [400, 'invalid field: ' + cumulative],
    [400, { code: 'insufficient_quota', message: cumulative }],
    [400, '当前会话上下文已接近 250K 上限'],
    [413, { code: 'context_length_exceeded' }],
    [400, JSON.stringify({ error: { message: '当前会话已达 100 轮上限' } })],
    [429, cumulative],
  ]
  await writeFile(usageFile, rows.map(([status, err]) => JSON.stringify({ provider: 'pirten', status, err })).join('\n'))
  const snap = buildSnapshot({
    config: {},
    relayStatus: { limitsDetected: 6, retrySucceeded: 2, retryFailed: 1, retryCancelled: 1 },
    usageFile,
    stateFile: join(dir, 'state'),
    mediaCacheDir: join(dir, 'media'),
    providersFile: join(dir, 'providers'),
  })
  assert.deepEqual(snap.usage.recent.map(e => e.category).reverse(), [
    'session_100',
    'turns',
    'other_err',
    'other_err',
    'context_near',
    'context',
    'turns',
    'other_err',
  ])
  assert.equal(snap.usage.counts.turns, 2)
  assert.equal(snap.usage.counts.contextNear, 1)
  assert.equal(snap.usage.counts.context, 1)
  assert.equal(snap.usage.counts.session100, 1)
  assert.equal(snap.relay.limitsDetected, 6)
  assert.equal(snap.relay.retrySucceeded, 2)
  assert.equal(snap.relay.retryFailed, 1)
  assert.equal(snap.relay.retryCancelled, 1)
})

test('two routes expose only selected provider IDs and counts, without paths, rules or query strings', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'pirten-scope-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const usageFile = join(dir, 'usage.jsonl'),
    providersFile = join(dir, 'providers.json')
  const base = 'http://127.0.0.1:18886'
  const args = {
    usageFile,
    providersFile,
    mediaCacheDir: join(dir, 'media'),
    stateFile: join(dir, 'state'),
    relayStatus: { ready: true, port: 18886, redactionHits: 4, redactedRequests: 2 },
    config: {
      redactTerms: ['term-private'],
      redactPatterns: ['issue-[0-9]{4}', '[invalid'],
      providerUpstreams: { 'pirten-2': 'https://secondary.example/private-path/v1' },
    },
  }
  await writeFile(
    usageFile,
    ['pirten', 'pirten-2', 'other']
      .map(provider => JSON.stringify({ provider, status: 400, err: provider + ': 当前会话已达 100 轮上限' }))
      .join('\n')
  )
  await writeFile(
    providersFile,
    JSON.stringify({
      providers: [
        { id: 'pirten', responses: base + '/v1' },
        { id: 'pirten-2', responses: base + '/pirten-2/v1' },
      ],
    })
  )
  let snap = buildSnapshot(args)
  assert.deepEqual(snap.config.providerIds, ['pirten', 'pirten-2'])
  assert.deepEqual(
    snap.routing.providers.map(r => r.routedToRelay),
    [true, true]
  )
  assert.equal(snap.usage.counts.turns, 2)
  assert.equal(snap.relay.redactionHits, 4)
  assert.equal(snap.config.patternCount, 1)
  assert.equal(snap.config.invalidPatterns, 1)
  assert.doesNotMatch(JSON.stringify(snap), /issue-|term-private|private-path|\[invalid/)
  args.config.providerIds = ['pirten-2']
  await writeFile(providersFile, JSON.stringify([{ id: 'pirten-2', responses: base + '/v1?private-query' }]))
  snap = buildSnapshot(args)
  assert.equal(snap.routing.providers.length, 1)
  assert.equal(snap.routing.routedToRelay, false)
  assert.equal(snap.usage.counts.total, 1)
  assert.equal(snap.usage.recent[0].provider, 'pirten-2')
  assert.doesNotMatch(JSON.stringify(snap), /private-query/)
})

test('configuration checks warn about ignored entries and a reused host without the new route', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'pirten-config-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const providersFile = join(dir, 'providers.json')
  const base = 'http://127.0.0.1:18886'
  await writeFile(providersFile, JSON.stringify([{ id: 'pirten-2', responses: base + '/pirten-2/v1' }]))
  const args = {
    providersFile,
    usageFile: join(dir, 'log'),
    stateFile: join(dir, 'state'),
    mediaCacheDir: join(dir, 'media'),
    relayReused: true,
    relayStatus: { ready: true, version: '0.4.3' },
    config: {
      providerIds: ['pirten', 'pirten', 'pirten-2', '../private', 'bad?id'],
      providerUpstreams: { 'pirten-2': 'https://second.example', pirten: 'ignored', unused: 'ignored' },
      redactPatterns: null,
      redactTerms: 'not-an-array',
    },
  }
  const snap = buildSnapshot(args)
  assert.equal(snap.config.invalidProviders, 3)
  assert.equal(snap.config.invalidUpstreams, 2)
  assert.equal(snap.config.invalidTerms, 1)
  assert.equal(snap.config.invalidPatterns, 1)
  assert.equal(snap.routing.routedToRelay, false)
  assert.equal(snap.routing.providers[1].loaded, false)
  assert.doesNotMatch(JSON.stringify(snap), /second\.example|private|ignored|unused|bad\?id|not-an-array/)
  args.relayStatus.readyProviders = ['pirten-2']
  assert.equal(buildSnapshot(args).routing.routedToRelay, true)
  args.config.providerUpstreams = null
  assert.equal(buildSnapshot(args).config.invalidUpstreams, 1)
  assert.equal(buildSnapshot(args).routing.routedToRelay, false)
})
