import { definitions, renderBadge } from './render.js'
import { projectActivity, renderProjectActivity } from './project-activity.js'
import { renderStarHistory } from './star-history.js'
import { renderTranslationStatus, translationStatus } from './translation-status.js'
import { packagingStatus, renderPackagingStatus } from './packaging-status.js'
import { contributors, contributorsJson, renderContributors } from './contributors.js'
import sources, { githubSources, starHistory } from './sources.js'

const SUCCESS_TTL = 300
const ERROR_TTL = 30
const STALE_TTL = 30 * 86400

export function parseData(data, definition) {
  if (typeof data?.message !== 'string' || data.isError || /inaccessible|invalid|not found|rate.limit|upstream|too many requests|token/i.test(data.message)) {
    throw new Error('Badge data unavailable')
  }
  const message = data.message.trim()
  if (!message || message.length > 64) throw new Error('Invalid badge value')
  if (!definition.workflow) return { value: message }
  if (/^(passing|success|succeeded)$/i.test(message)) return { value: 'Passing', state: 'passing' }
  if (/^(failing|failure|failed|timed out|action required)$/i.test(message)) return { value: 'Failing', state: 'failing' }
  if (/^(running|in progress|importing|starting|queued|pending|waiting|requested)$/i.test(message)) return { value: /queued|pending|waiting|requested/i.test(message) ? 'Queued' : 'Running', state: 'pending' }
  return { value: message[0].toUpperCase() + message.slice(1), state: 'unknown' }
}

function widgetResponse(body, ttl, status = 200, type = 'image/svg+xml') {
  return new Response(body, {
    status,
    headers: {
      'Content-Type': `${type}; charset=utf-8`,
      'Cache-Control': `public, max-age=${ttl}`,
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'none'; img-src data:; style-src 'unsafe-inline'"
    }
  })
}

export async function handleRequest(request, env, ctx, dependencies = {}) {
  const url = new URL(request.url)
  if (!['GET', 'HEAD'].includes(request.method)) return new Response('Method not allowed', { status: 405, headers: { Allow: 'GET, HEAD' } })
  const match = /^\/([a-z0-9-]+)\.(svg|json)$/.exec(url.pathname)
  const key = match?.[1]
  // The website builds its contributors page from the same data.
  if (match?.[2] === 'json' && key !== 'contributors') return new Response('Not found', { status: 404 })
  const format = match?.[2]
  const theme = key?.endsWith('-light') ? 'light' : 'dark'
  const widgetKey = theme === 'light' ? key.slice(0, -6) : key
  const widget = {
    'star-history': { load: starHistory, render: renderStarHistory },
    'project-activity': { load: projectActivity, render: renderProjectActivity },
    'translation-status': { load: translationStatus, render: renderTranslationStatus },
    'packaging-status': { load: packagingStatus, render: renderPackagingStatus },
    contributors: format === 'json'
      ? { load: (env, fetch, ctx) => contributors(env, fetch, ctx, { avatars: false }), render: data => data && contributorsJson(data), type: 'application/json' }
      : { load: contributors, render: renderContributors }
  }[widgetKey] ?? null
  if (!key || (!widget && !Object.hasOwn(definitions, key))) return new Response('Badge not found', { status: 404 })
  const definition = definitions[key]
  if (!widget && !Object.hasOwn(sources, key) && !Object.hasOwn(githubSources, key)) {
    const response = widgetResponse(renderBadge(definition), 86400)
    return request.method === 'HEAD' ? new Response(null, response) : response
  }
  // Ignore query strings so callers cannot bypass the upstream request cache.
  // Rendered widgets must not survive a deployment that changes their design.
  const cacheUrl = new URL(`${url.origin}/${key}.${format}`)
  if (widget && env?.CF_VERSION_METADATA?.id) cacheUrl.searchParams.set('version', env.CF_VERSION_METADATA.id)
  const cacheKey = new Request(cacheUrl)
  const cache = dependencies.cache ?? caches.default
  const hit = await cache.match(cacheKey)
  if (hit) return request.method === 'HEAD' ? new Response(null, hit) : hit
  const upstreamFetch = dependencies.fetch ?? fetch
  const staleUrl = new URL(cacheUrl)
  const staleKey = new Request(`${staleUrl}${staleUrl.search ? '&' : '?'}stale`)
  let response
  try {
    let data
    let svg
    let ttl = SUCCESS_TTL
    if (widget) {
      data = await widget.load(env ?? {}, upstreamFetch, ctx)
      svg = widget.render(data, theme)
      // Render again soon while avatars are still being cached.
      ttl = data?.incomplete ? ERROR_TTL : 21600
    } else {
      if (Object.hasOwn(githubSources, key)) {
        data = await githubSources[key](env ?? {}, upstreamFetch)
      } else {
        const upstream = await upstreamFetch(sources[key], {
          headers: { Accept: 'application/json' },
          signal: AbortSignal.timeout(10000)
        })
        if (!upstream.ok) throw new Error(`Upstream status ${upstream.status}`)
        data = await upstream.json()
      }
      const { value, state } = parseData(data, definition)
      svg = renderBadge(definition, value, state)
    }
    response = widgetResponse(svg, ttl, 200, widget?.type)
    ctx.waitUntil(cache.put(staleKey, widgetResponse(svg, STALE_TTL, 200, widget?.type)))
  } catch (error) {
    console.error(`${key}: ${error.message}`)
    // Show the last real value while a feed is down; never display a sample value.
    const stale = await cache.match(staleKey)
    if (stale) response = widgetResponse(await stale.text(), ERROR_TTL, 200, widget?.type)
    // Data consumers must fail instead of treating a placeholder as an empty list.
    else if (format === 'json') response = widgetResponse('{"error":"unavailable"}', ERROR_TTL, 503, widget.type)
    else response = widgetResponse(widget ? widget.render(null, theme) : renderBadge(definition, 'Unavailable', 'unknown'), ERROR_TTL)
  }
  ctx.waitUntil(cache.put(cacheKey, response.clone()))
  return request.method === 'HEAD' ? new Response(null, response) : response
}

export default { fetch: handleRequest }
