import { providerList } from '../pirten-continuation.middleware.js'

// Each provider has a distinct local endpoint. Only the original route has a
// default upstream. A missing or invalid secondary address must never send its
// authorization header to another provider.
function targetFor(raw, port, primary) {
  if (typeof raw !== 'string') return null
  raw = raw.trim()
  if (!/^https?:\/\/[^/]/i.test(raw) || /[\s\\?#]/.test(raw)) return null
  let upstream
  try { upstream = new URL(raw) } catch { return null }
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(upstream.hostname.replace(/\.$/, ''))
  const targetPort = Number(upstream.port || (upstream.protocol === 'https:' ? 443 : 80))
  if (upstream.username || upstream.password || !targetPort || (local && targetPort === port) ||
      (!primary && !local && upstream.protocol !== 'https:')) return null
  let path = upstream.pathname.replace(/\/+$/, '')
  if (path.endsWith('/responses')) path = path.slice(0, -'/responses'.length)
  upstream.pathname = (path || '/v1') + '/responses'
  return upstream.href
}

function upstreamMap(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : null
}

export function invalidUpstreams(raw, routes) {
  const extra = upstreamMap(raw.providerUpstreams)
  if (!extra) return Number(raw.providerUpstreams !== undefined)
  return Object.keys(extra).filter(id => id === 'pirten' || !routes.some(r => r.id === id && r.target)).length
}

export function providerRoutes(raw, port) {
  const ids = providerList(raw.providerIds)
  const extra = upstreamMap(raw.providerUpstreams)
  return ids.map(id => {
    const primary = id === 'pirten'
    const base = primary ? raw.upstreamBase : extra && Object.hasOwn(extra, id) ? extra[id] : undefined
    const path = (primary ? '' : '/' + id) + '/v1'
    return { id, path, target: targetFor(base, port, primary) }
  })
}
