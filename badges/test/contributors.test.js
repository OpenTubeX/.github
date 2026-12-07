import { test } from 'node:test'
import assert from 'node:assert/strict'
import { contributors, renderContributors } from '../src/contributors.js'
import { handleRequest } from '../src/index.js'
import { crowdinApiBase } from '../src/translation-status.js'

const env = { GITHUB_TOKEN: 'github', CROWDIN_TOKEN: 'crowdin', CROWDIN_PROJECT_ID: '123456' }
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

test('contributors credit merged pull requests, implemented issues and translators', async () => {
  const { groups, incomplete } = await contributors(env, upstream(), memoryCache())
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

test('contributors stay within the Workers Free subrequest limit and finish from the avatar cache', async () => {
  const many = Array.from({ length: 60 }, (_, index) => ({ author: user(`person${index}`, 100 + index) }))
  pulls.push(...many)
  try {
    const cache = memoryCache()
    let operations = 0
    // Cloudflare counts Cache API calls as subrequests as well.
    const counted = { match: key => { operations++; return cache.match(key) }, put: (key, value) => { operations++; return cache.put(key, value) } }
    let data
    let renders = 0
    do {
      const calls = []
      operations = 0
      data = await contributors(env, upstream(calls), counted)
      renders++
      assert.ok(calls.length + operations <= 44, `${calls.length + operations} subrequests`)
    } while (data.incomplete && renders < 10)
    assert.equal(data.incomplete, false)
    assert.equal(renders, 4)
    assert.ok(data.groups.flatMap(group => group.people).every(person => person.image || ['G', 'lol'].includes(person.name)))
  } finally {
    pulls.splice(-many.length)
  }
})

test('contributors reject missing tokens and failed reports', async () => {
  await assert.rejects(contributors({ ...env, GITHUB_TOKEN: '' }, upstream(), memoryCache()))
  await assert.rejects(contributors({ ...env, CROWDIN_TOKEN: '' }, upstream(), memoryCache()))
  const failing = upstream()
  await assert.rejects(contributors(env, async (url, init) => url.endsWith('/reports/report-1') ? Response.json({ data: { status: 'failed' } }) : failing(url, init), memoryCache()))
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

test('contributors JSON lists profile and avatar URLs without fetching avatars and fails without data', async () => {
  const calls = []
  const request = async fetch => {
    const pending = []
    const response = await handleRequest(new Request('https://badges.example/contributors.json'), env, { waitUntil: promise => pending.push(promise) }, { cache: memoryCache(), fetch })
    await Promise.all(pending)
    return response
  }
  const response = await request(upstream(calls))
  assert.equal(response.headers.get('Content-Type'), 'application/json; charset=utf-8')
  const { groups } = await response.json()
  assert.deepEqual(groups[0].people[1], { name: 'coder', url: 'https://github.com/coder', avatar: avatar(1), count: 2, weblate: 0, maintainer: false })
  assert.ok(!calls.some(url => url.includes('avatars.githubusercontent.com')))
  assert.equal((await request(async () => new Response('', { status: 503 }))).status, 503)
  assert.equal((await handleRequest(new Request('https://badges.example/stars.json'), env, { waitUntil() {} })).status, 404)
})
