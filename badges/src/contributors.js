import { widgetThemes } from './widget-theme.js'
import { text, icon } from './render.js'
import { crowdinApiBase } from './translation-status.js'

const REPO = 'repo:OpenTubeX/OpenTubeX'
// Maintainers merge most pull requests themselves; searching without them keeps
// the pull request and issue queries to a page or two.
const maintainers = [{ login: 'D3SOX', id: 24937357 }]
// Translators from the Weblate project that preceded Crowdin, with their commit
// counts. Only people whose commits name a GitHub or Weblate account link anywhere.
const weblateTranslators = [
  { name: 'duht66', url: 'https://github.com/duht66', avatar: 'https://avatars.githubusercontent.com/u/239051708?s=64&v=4', weblate: 41 },
  { name: 'lol', weblate: 2 },
  { name: 'G', url: 'https://hosted.weblate.org/user/gunit/', weblate: 2 },
  { name: 'Mountain Cairn', weblate: 1 }
]
// Workers Free allows 50 subrequests per request, and KV and cache calls count
// too. A refresh needs up to 13 for the data and about 6 for storage, so it
// fetches at most this many avatars and later refreshes add the rest.
const avatarFetchBudget = 25
// One KV record holds the data and the inlined avatars. Unlike the Cache API it
// is shared by every Cloudflare location, so GitHub's image proxy gets a complete
// image without waiting for GitHub and Crowdin.
const recordKey = 'contributors'
const refreshAfter = 6 * 3600 * 1000
const retryAfter = 60 * 1000
const maxAvatarBytes = 64 * 1024
const avatarSize = 36
const perRow = 16
// Spread each row across the full content width between the 26px margins.
const avatarGap = (740 - 52 - perRow * avatarSize) / (perRow - 1)

async function json(response, name) {
  if (!response.ok) throw new Error(`${name} status ${response.status}`)
  return response.json()
}

async function graphql(query, variables, env, fetch) {
  if (!env.GITHUB_TOKEN) throw new Error('Missing GitHub token')
  const body = await json(await fetch('https://api.github.com/graphql', {
    method: 'POST',
    headers: { Authorization: `Bearer ${env.GITHUB_TOKEN}`, 'User-Agent': 'opentubex-badges', 'Content-Type': 'application/json' },
    body: JSON.stringify({ query, variables }),
    signal: AbortSignal.timeout(10000)
  }), 'GitHub')
  if (body.errors?.length || !body.data) throw new Error('GitHub GraphQL error')
  return body.data
}

async function search(filter, fields, env, fetch) {
  const query = `query($q: String!, $after: String) { search(query: $q, type: ISSUE, first: 100, after: $after) { pageInfo { hasNextPage endCursor } nodes { ... on ${fields} } } }`
  const exclusions = maintainers.map(({ login }) => ` -author:${login}`).join('')
  const nodes = []
  let after = null
  for (let page = 0; page < 10; page++) {
    const result = (await graphql(query, { q: `${REPO} ${filter}${exclusions}`, after }, env, fetch)).search
    if (!Array.isArray(result?.nodes)) throw new Error('Invalid GitHub search')
    nodes.push(...result.nodes)
    if (!result.pageInfo?.hasNextPage) return nodes
    after = result.pageInfo.endCursor
  }
  throw new Error('GitHub search exceeds pagination limit')
}

const author = 'author { __typename login avatarUrl(size: 64) }'

const personKey = name => name.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '')

function tally(people, entries) {
  for (const entry of entries) {
    const key = personKey(entry.name)
    const person = people.get(key)
    if (!person) {
      people.set(key, { count: 0, ...entry })
      continue
    }
    person.count += entry.count ?? 0
    if (entry.weblate) person.weblate = (person.weblate ?? 0) + entry.weblate
    person.url ??= entry.url
    person.avatar ??= entry.avatar
  }
  return people
}

// Maintainers come first, then everyone by contributions; Weblate commits count
// as single contributions because the old project's string counts are gone.
const ranked = people => [...people.values()].sort((a, b) =>
  Number(Boolean(b.maintainer)) - Number(Boolean(a.maintainer)) ||
  b.count + (b.weblate ?? 0) - a.count - (a.weblate ?? 0) ||
  a.name.localeCompare(b.name, 'en'))

function githubPeople(nodes) {
  return nodes.filter(node => node?.author?.__typename === 'User' && typeof node.author.login === 'string')
    .map(({ author }) => ({ name: author.login, url: `https://github.com/${author.login}`, avatar: author.avatarUrl, count: 1 }))
}

async function crowdin(path, env, fetch, init = {}) {
  return json(await fetch(`${crowdinApiBase}/${env.CROWDIN_PROJECT_ID}${path}`, {
    ...init,
    headers: { Accept: 'application/json', Authorization: `Bearer ${env.CROWDIN_TOKEN}`, 'User-Agent': 'opentubex-badges', ...init.headers },
    signal: AbortSignal.timeout(10000)
  }), 'Crowdin')
}

// The top members report counts every string each person translated or approved.
// It excludes the project owner, whose account uploads the machine translations.
async function crowdinTranslators(env, fetch) {
  if (!env.CROWDIN_TOKEN || !/^\d+$/.test(String(env.CROWDIN_PROJECT_ID ?? '').trim())) throw new Error('Missing Crowdin configuration')
  const owner = String((await crowdin('', env, fetch)).data?.userId)
  const report = await crowdin('/reports', env, fetch, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'top-members', schema: { unit: 'strings', format: 'json' } })
  })
  const id = report.data?.identifier
  if (typeof id !== 'string' || !/^[\w-]+$/.test(id)) throw new Error('Invalid Crowdin report')
  for (let attempt = 0; attempt < 4; attempt++) {
    const status = (await crowdin(`/reports/${id}`, env, fetch)).data?.status
    if (status === 'finished') {
      const url = (await crowdin(`/reports/${id}/download`, env, fetch)).data?.url
      if (typeof url !== 'string' || !url.startsWith('https://')) throw new Error('Invalid Crowdin report URL')
      const members = (await json(await fetch(url, { signal: AbortSignal.timeout(10000) }), 'Crowdin report')).data
      if (!Array.isArray(members)) throw new Error('Invalid Crowdin report')
      return members.filter(({ user, translated, approved }) => user && String(user.id) !== owner && (translated > 0 || approved > 0) && typeof user.username === 'string')
        .map(({ user, translated = 0, approved = 0 }) => ({
          name: user.username,
          url: `https://crowdin.com/profile/${encodeURIComponent(user.username)}`,
          avatar: user.avatarUrl,
          count: translated + approved
        }))
    }
    if (status === 'failed' || status === 'canceled') throw new Error('Crowdin report failed')
    await new Promise(resolve => setTimeout(resolve, 1000))
  }
  throw new Error('Crowdin report timed out')
}

function base64(bytes) {
  let binary = ''
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  return btoa(binary)
}

async function fetchAvatar(url, fetch) {
  const response = await fetch(url, { signal: AbortSignal.timeout(10000) })
  const type = response.headers.get('Content-Type')?.split(';')[0]
  if (!response.ok || !/^image\/(png|jpeg|gif|webp)$/.test(type)) throw new Error(`Avatar status ${response.status}`)
  const bytes = new Uint8Array(await response.arrayBuffer())
  if (bytes.length > maxAvatarBytes) throw new Error('Avatar too large')
  return `data:${type};base64,${base64(bytes)}`
}

const avatarHosts = /^https:\/\/(avatars\.githubusercontent\.com|crowdin-static\.cf-downloads\.crowdin\.com)\//

async function collectGroups(env, fetch) {
  const [pulls, issues, translators] = await Promise.all([
    search('is:pr is:merged', `PullRequest { ${author} }`, env, fetch),
    search('is:issue is:closed reason:completed', `Issue { ${author} timelineItems(itemTypes: CLOSED_EVENT, last: 1) { nodes { ... on ClosedEvent { closer { __typename } } } } }`, env, fetch),
    crowdinTranslators(env, fetch)
  ])
  const maintainerEntries = maintainers.map(({ login, id }) => ({
    name: login, url: `https://github.com/${login}`, avatar: `https://avatars.githubusercontent.com/u/${id}?s=64&v=4`, count: 0, maintainer: true
  }))
  // Count only issues that a pull request or commit closed, not answered questions.
  const implemented = issues.filter(issue => ['PullRequest', 'Commit'].includes(issue?.timelineItems?.nodes?.[0]?.closer?.__typename))
  const groups = [
    { id: 'code', label: 'Code', icon: 'code', people: ranked(tally(new Map(), [...maintainerEntries, ...githubPeople(pulls)])) },
    { id: 'translations', label: 'Translations', icon: 'translate', people: ranked(tally(tally(new Map(), translators), weblateTranslators)) },
    { id: 'issues', label: 'Implemented ideas and bug reports', icon: 'discussion', people: ranked(tally(new Map(), githubPeople(implemented))) }
  ]
  return groups
}

const people = groups => groups.flatMap(group => group.people)
const wantedAvatars = groups => [...new Set(people(groups).map(person => person.avatar).filter(url => typeof url === 'string' && avatarHosts.test(url)))]

// GitHub renders README images without loading the resources they reference, so
// every avatar is inlined as a data URL.
async function refresh(env, fetch, previous) {
  const now = Date.now()
  const fresh = previous && now - previous.updatedAt < refreshAfter
  const groups = fresh ? previous.groups : await collectGroups(env, fetch)
  const cached = previous?.avatars ?? {}
  const wanted = wantedAvatars(groups)
  const fetched = {}
  await Promise.all(wanted.filter(url => !cached[url]).slice(0, avatarFetchBudget).map(async url => {
    try {
      fetched[url] = await fetchAvatar(url, fetch)
    } catch (error) {
      console.error(`avatar: ${error.message}`)
    }
  }))
  // Keep only the avatars that are still shown so departed URLs do not pile up.
  const avatars = Object.fromEntries(wanted.map(url => [url, fetched[url] ?? cached[url]]).filter(([, image]) => image))
  const record = { groups, avatars, updatedAt: fresh ? previous.updatedAt : now, attemptedAt: now }
  await env.CONTRIBUTORS.put(recordKey, JSON.stringify(record))
  return record
}

let attemptedAt = 0

// Serves the stored record and refreshes it in the background when it is old or
// still misses avatars. Only the very first request waits for a refresh.
async function loadRecord(env, fetch, ctx) {
  if (!env.CONTRIBUTORS) throw new Error('Missing contributors store')
  const record = await env.CONTRIBUTORS.get(recordKey, 'json')
  const now = Date.now()
  const incomplete = record && wantedAvatars(record.groups).some(url => !record.avatars[url])
  const due = !record || incomplete || now - record.updatedAt > refreshAfter
  if (!due || now - Math.max(attemptedAt, record?.attemptedAt ?? 0) < retryAfter) return record
  attemptedAt = now
  if (!record) return refresh(env, fetch, null)
  const pending = refresh(env, fetch, record).catch(error => {
    console.error(`contributors refresh: ${error.message}`)
    return record
  })
  if (!ctx) return pending
  ctx.waitUntil(pending)
  return record
}

// Lets tests run refreshes back to back.
export function resetContributorsRetry() {
  attemptedAt = 0
}

// Pass avatars: false to get the avatar URLs without inlining them, as the website does.
export async function contributors(env, fetch, ctx, { avatars = true } = {}) {
  const record = await loadRecord(env, fetch, ctx)
  if (!record) throw new Error('No contributors data')
  const groups = record.groups.map(group => ({ ...group, people: group.people.map(person => ({ ...person })) }))
  if (!avatars) return { groups, incomplete: false }
  for (const person of people(groups)) person.image = record.avatars[person.avatar] ?? null
  return { groups, incomplete: people(groups).some(person => !person.image && avatarHosts.test(person.avatar ?? '')) }
}

export function contributorsJson(data) {
  return JSON.stringify({
    groups: data.groups.map(({ id, label, people }) => ({
      id,
      label,
      people: people.map(({ name, url = null, avatar = null, count, weblate = 0, maintainer = false }) => ({ name, url, avatar, count, weblate, maintainer }))
    }))
  })
}

function initials(name) {
  return (name.match(/[\p{L}\p{N}]/u)?.[0] ?? '?').toUpperCase()
}

export function renderContributors(data, theme = 'dark') {
  const palette = widgetThemes[theme]
  const label = (value, x, y, size = 13, weight = 'Medium', color = palette.muted) => text(value, x, y, size, weight, color).svg
  const unique = data ? new Set(data.groups.flatMap(group => group.people.map(person => personKey(person.name)))).size : 0
  const title = data ? `Contributors: ${unique} people` : 'Contributors: Unavailable'
  let content = icon('heart', 26, 24, palette.accent, 22) + label('Contributors', 60, 43, 21, 'SemiBold', palette.foreground)
  content += label(data ? 'Code, translations, and the ideas and bug reports behind them' : 'GitHub and Crowdin', 26, 70)
  const count = data ? `${unique} people` : 'Unavailable'
  const countText = text(count, 0, 0, 16, 'SemiBold', palette.countText)
  content += `<rect x="${690 - countText.width}" y="24" width="${countText.width + 24}" height="34" rx="10" fill="${palette.countBackground}"/>`
  content += label(count, 702 - countText.width, 46, 16, 'SemiBold', palette.countText)
  let y = 96
  if (data) {
    for (const group of data.groups) {
      if (!group.people.length) continue
      const heading = text(group.label, 50, y + 13, 13, 'SemiBold', palette.foreground)
      content += icon(group.icon, 26, y, palette.accent, 16) + heading.svg + label(String(group.people.length), 58 + heading.width, y + 13)
      y += 26
      group.people.forEach((person, index) => {
        const x = +(26 + (index % perRow) * (avatarSize + avatarGap)).toFixed(2)
        const top = y + Math.floor(index / perRow) * (avatarSize + avatarGap)
        const r = avatarSize / 2
        content += person.image
          ? `<image href="${person.image}" x="${x}" y="${top}" width="${avatarSize}" height="${avatarSize}" clip-path="url(#avatar)" preserveAspectRatio="xMidYMid slice"/>`
          : `<circle cx="${x + r}" cy="${top + r}" r="${r}" fill="${palette.cell}"/>` + label(initials(person.name), x + r - text(initials(person.name), 0, 0, 14, 'SemiBold').width / 2, top + r + 5, 14, 'SemiBold', palette.foreground)
        content += `<circle cx="${x + r}" cy="${top + r}" r="${r - .5}" fill="none" stroke="${palette.border}"/>`
      })
      y += Math.ceil(group.people.length / perRow) * (avatarSize + avatarGap) + 14
    }
  } else {
    content += label('Contributors are temporarily unavailable', 26, 108, 15)
    y = 132
  }
  const height = y + 6
  return `<svg xmlns="http://www.w3.org/2000/svg" width="740" height="${height}" viewBox="0 0 740 ${height}" role="img" aria-label="${title}"><title>${title}</title><desc>People who contributed code, translations, or ideas and bug reports that were implemented.</desc><defs><linearGradient id="ocean" x2="1" y2="1"><stop stop-color="${palette.backgroundStart}"/><stop offset="1" stop-color="${palette.backgroundEnd}"/></linearGradient><clipPath id="avatar" clipPathUnits="objectBoundingBox"><circle cx=".5" cy=".5" r=".5"/></clipPath></defs><rect x=".5" y=".5" width="739" height="${height - 1}" rx="12" fill="url(#ocean)" stroke="${palette.border}" stroke-opacity=".65"/>${content}</svg>`
}
