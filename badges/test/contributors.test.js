import { test } from 'node:test'
import assert from 'node:assert/strict'
import { contributors, renderContributors, resetContributorsRetry } from '../src/contributors.js'
import { handleRequest } from '../src/index.js'
import { crowdinApiBase } from '../src/translation-status.js'

const config = { GITHUB_TOKEN: 'github', CROWDIN_TOKEN: 'crowdin', CROWDIN_PROJECT_ID: '123456' }
// Workers KV with a counter, because Cloudflare counts KV calls as subrequests.
function memoryKv() {
  const entries = new Map()
  const kv = {
    operations: 0,
    get: async (key, type) => { kv.operations++; const value = entries.get(key); return value === undefined ? null : type === 'json' ? JSON.parse(value) : value },
    put: async (key, value) => { kv.operations++; entries.set(key, value) },
    // Makes the stored record old enough to refresh again.
    age: hours => { const record = JSON.parse(entries.get('contributors')); record.attemptedAt = 0; record.updatedAt -= hours * 3600 * 1000; entries.set('contributors', JSON.stringify(record)) }
  }
  return kv
}
const fresh = () => {
  resetContributorsRetry()
  return { ...config, CONTRIBUTORS: memoryKv() }
}
const avatar = id => `https://avatars.githubusercontent.com/u/${id}?s=64&v=4`
const user = (login, id) => ({ __typename: 'User', login, avatarUrl: avatar(id) })
const closedBy = (author, closer) => ({ author, timelineItems: { nodes: closer ? [{ closer: { __typename: closer } }] : [] } })
const pulls = [{ author: user('coder', 1) }, { author: user('coder', 1) }, { author: { __typename: 'Bot', login: 'dependabot' } }, { author: null }]
const issues = [closedBy(user('reporter', 2), 'PullRequest'), closedBy(user('fixed-by-commit', 3), 'Commit'), closedBy(user('question', 4), null)]
const report = {
  data: [
    { user: { id: '7', username: 'owner', avatarUrl: 'https://crowdin-static.cf-downloads.crowdin.com/avatar/7/medium/a.png' }, translated: 900 },
    { user: { id: '8', username: 'Mountain-Cairn', avatarUrl: 'https://crowdin-static.cf-downloads.crowdin.com/avatar/8/medium/b.png' }, translated: 3, approved: 1 },
    { user: { id: '9', username: 'idle' }, translated: 0, approved: 0 }
  ]
}

function upstream(calls = []) {
  return async (url, init = {}) => {
    calls.push(url)
    if (url === 'https://api.github.com/graphql') {
      const { q } = JSON.parse(init.body).variables
      assert.match(q, /-author:D3SOX/)
      return Response.json({ data: { search: { pageInfo: { hasNextPage: false }, nodes: q.includes('is:pr') ? pulls : issues } } })
    }
    if (url === `${crowdinApiBase}/123456`) return Response.json({ data: { userId: 7 } })
    if (url === `${crowdinApiBase}/123456/reports`) return Response.json({ data: { identifier: 'report-1' } })
    if (url === `${crowdinApiBase}/123456/reports/report-1`) return Response.json({ data: { status: 'finished' } })
    if (url === `${crowdinApiBase}/123456/reports/report-1/download`) return Response.json({ data: { url: 'https://crowdin-tmp.example/report.json' } })
    if (url === 'https://crowdin-tmp.example/report.json') return Response.json(report)
    return new Response(new Uint8Array([137, 80, 78, 71]), { headers: { 'Content-Type': 'image/png' } })
  }
}

const memoryCache = () => {
  const entries = new Map()
  return { match: async key => entries.get(key.url)?.clone(), put: async (key, response) => { entries.set(key.url, response) } }
}
const env = config

test('contributors credit merged pull requests, implemented issues and translators', async () => {
  const { groups, incomplete } = await contributors(fresh(), upstream())
  const names = Object.fromEntries(groups.map(group => [group.id, group.people.map(person => `${person.name}:${person.count}:${person.weblate ?? 0}`)]))
  assert.deepEqual(names, {
    code: ['D3SOX:0:0', 'coder:2:0'],
    // The project owner's machine translations and members without translations are excluded;
    // the Crowdin and Weblate accounts of the same person are merged.
    translations: ['duht66:0:41', 'Mountain-Cairn:4:1', 'G:0:2', 'lol:0:2'],
    issues: ['fixed-by-commit:1:0', 'reporter:1:0']
  })
  assert.equal(groups[1].people[1].url, 'https://crowdin.com/profile/Mountain-Cairn')
  assert.equal(groups[1].people.find(person => person.name === 'lol').url, undefined)
  assert.equal(incomplete, false)
  assert.ok(groups[0].people.every(person => person.image === 'data:image/png;base64,iVBORw=='))
  assert.equal(groups[1].people.find(person => person.name === 'lol').image, null)
})

test('contributor refreshes stay within the Workers Free subrequest limit and add missing avatars', async () => {
  const many = Array.from({ length: 60 }, (_, index) => ({ author: user(`person${index}`, 100 + index) }))
  pulls.push(...many)
  try {
    const store = fresh()
    let data
    let refreshes = 0
    do {
      const calls = []
      store.CONTRIBUTORS.operations = 0
      resetContributorsRetry()
      if (refreshes) store.CONTRIBUTORS.age(0)
      data = await contributors(store, upstream(calls))
      refreshes++
      // The request handler adds up to four cache calls of its own.
      assert.ok(calls.length + store.CONTRIBUTORS.operations <= 46, `${calls.length + store.CONTRIBUTORS.operations} subrequests`)
      // Avatar-only refreshes reuse the stored data instead of asking GitHub and Crowdin again.
      if (refreshes > 1) assert.ok(!calls.some(url => url.startsWith('https://api.')))
    } while (data.incomplete && refreshes < 10)
    assert.equal(data.incomplete, false)
    assert.equal(refreshes, 3)
    assert.ok(data.groups.flatMap(group => group.people).every(person => person.image || ['G', 'lol'].includes(person.name)))
  } finally {
    pulls.splice(-many.length)
  }
})

test('contributors serve the stored record at once and refresh old data in the background', async () => {
  const store = fresh()
  await contributors(store, upstream())
  store.CONTRIBUTORS.age(7)
  resetContributorsRetry()
  pulls.push({ author: user('newcomer', 50) })
  try {
    const pending = []
    const calls = []
    const stale = await contributors(store, upstream(calls), { waitUntil: promise => pending.push(promise) })
    assert.ok(!stale.groups[0].people.some(person => person.name === 'newcomer'))
    assert.equal(pending.length, 1)
    await Promise.all(pending)
    resetContributorsRetry()
    const updated = await contributors(store, upstream())
    assert.ok(updated.groups[0].people.some(person => person.name === 'newcomer' && person.image))
    // A failed refresh keeps serving the stored record.
    store.CONTRIBUTORS.age(7)
    resetContributorsRetry()
    const kept = await contributors(store, async () => new Response('', { status: 503 }))
    assert.ok(kept.groups[0].people.some(person => person.name === 'newcomer'))
  } finally {
    pulls.pop()
  }
})

test('contributors reject missing configuration and failed reports without stored data', async () => {
  await assert.rejects(contributors(config, upstream()))
  await assert.rejects(contributors({ ...fresh(), GITHUB_TOKEN: '' }, upstream()))
  await assert.rejects(contributors({ ...fresh(), CROWDIN_TOKEN: '' }, upstream()))
  const failing = upstream()
  await assert.rejects(contributors(fresh(), async (url, init) => url.endsWith('/reports/report-1') ? Response.json({ data: { status: 'failed' } }) : failing(url, init)))
})

test('contributors render one avatar or initial per person and count each person once', () => {
  const people = names => names.map(name => ({ name, count: 1, image: name === 'b' ? null : 'data:image/png;base64,AA==' }))
  const svg = renderContributors({ groups: [
    { label: 'Code', icon: 'code', people: people(['a', 'b']) },
    { label: 'Translations', icon: 'translate', people: [] },
    { label: 'Implemented ideas and bug reports', icon: 'discussion', people: people(['A', 'c']) }
  ] })
  assert.match(svg, /<title>Contributors: 3 people<\/title>/)
  assert.equal((svg.match(/<image /g) ?? []).length, 3)
  assert.ok(!/<text|NaN|Infinity|undefined/.test(svg))
  assert.match(renderContributors(null, 'light'), /<title>Contributors: Unavailable<\/title>/)
})

test('contributors JSON lists profile and avatar URLs and fails without data', async () => {
  const request = async (store, fetch) => {
    const pending = []
    const response = await handleRequest(new Request('https://badges.example/contributors.json'), store, { waitUntil: promise => pending.push(promise) }, { cache: memoryCache(), fetch })
    await Promise.all(pending)
    return response
  }
  const response = await request(fresh(), upstream())
  assert.equal(response.headers.get('Content-Type'), 'application/json; charset=utf-8')
  const { groups } = await response.json()
  assert.deepEqual(groups[0].people[1], { name: 'coder', url: 'https://github.com/coder', avatar: avatar(1), count: 2, weblate: 0, maintainer: false })
  assert.ok(!JSON.stringify(groups).includes('data:'))
  assert.equal((await request(fresh(), async () => new Response('', { status: 503 }))).status, 503)
  assert.equal((await handleRequest(new Request('https://badges.example/stars.json'), env, { waitUntil() {} })).status, 404)
})
