import { test } from 'node:test'
import assert from 'node:assert/strict'
import { handleRequest } from '../src/index.js'
import { crowdinApiBase, renderTranslationStatus, translationStatus } from '../src/translation-status.js'

const env = { CROWDIN_TOKEN: 'secret', CROWDIN_PROJECT_ID: '123456' }
const projectUrl = `${crowdinApiBase}/123456`
const progressUrl = `${crowdinApiBase}/123456/languages/progress?limit=500&offset=0`
const entry = (languageId, translated, total = 3635) => ({ data: { languageId, phrases: { total, translated } } })
const responses = {
  [projectUrl]: {
    data: {
      targetLanguages: [
        { id: 'de', name: 'German' },
        { id: 'en-GB', name: 'English, United Kingdom' },
        { id: 'af', name: 'Afrikaans' }
      ]
    }
  },
  [progressUrl]: {
    data: [entry('de', 3634), entry('en-GB', 3635), entry('af', 763)]
  }
}

test('translation status reads Crowdin target languages and progress with Bearer auth', async () => {
  const calls = []
  const languages = await translationStatus(env, async (url, options) => {
    calls.push({ url, auth: options.headers.Authorization })
    return Response.json(responses[url])
  })
  assert.deepEqual(languages.map(({ name }) => name), ['Afrikaans', 'English, United Kingdom', 'German'])
  assert.deepEqual(calls, [
    { url: projectUrl, auth: 'Bearer secret' },
    { url: progressUrl, auth: 'Bearer secret' }
  ])
})

test('translation status rejects missing config, failures and invalid progress payloads', async () => {
  await assert.rejects(translationStatus({}, async () => Response.json({})))
  await assert.rejects(translationStatus({ CROWDIN_TOKEN: 'secret', CROWDIN_PROJECT_ID: 'abc' }, async () => Response.json({})))
  for (const progressResponse of [
    new Response('', { status: 429 }),
    Response.json({ data: [] }),
    Response.json({ data: [entry('de', 4000)] }),
    Response.json({ data: [{ data: { languageId: '', phrases: { total: 10, translated: 1 } } }] }),
    Response.json({ data: [entry('de', 1, -1)] })
  ]) {
    await assert.rejects(translationStatus(env, async url =>
      url === projectUrl ? Response.json(responses[projectUrl]) : progressResponse.clone()
    ))
  }
})

test('translation status shows rounded-down totals for every language', () => {
  const svg = renderTranslationStatus([
    { name: 'German', translated: 3634, total: 3635 },
    { name: 'Afrikaans', translated: 0, total: 3635 },
    { name: 'Lao', translated: 0, total: 0 }
  ])
  assert.match(svg, /<title>Translation status: 49% translated into 3 languages<\/title>/)
  assert.match(svg, /on Crowdin/)
  assert.equal((svg.match(/<clipPath /g) ?? []).length, 3)
  assert.ok(!/<text|NaN|Infinity|undefined/.test(svg))
  assert.match(renderTranslationStatus(null, 'light'), /<title>Translation status: Unavailable<\/title>/)
})

test('translation status route renders both themes and badge from cached Crowdin responses', async () => {
  const entries = new Map()
  let calls = 0
  const dependencies = {
    cache: { match: async key => entries.get(key.url)?.clone(), put: async (key, response) => { entries.set(key.url, response) } },
    fetch: async url => { calls++; return Response.json(responses[url]) }
  }
  const request = async path => {
    const pending = []
    const response = await handleRequest(new Request(`https://badges.example${path}`), env, { waitUntil: promise => pending.push(promise) }, dependencies)
    await Promise.all(pending)
    return response
  }
  const dark = await request('/translation-status.svg')
  assert.equal(dark.headers.get('Cache-Control'), 'public, max-age=21600')
  assert.match(await dark.text(), /#0C0C0C/)
  assert.match(await (await request('/translation-status-light.svg')).text(), /#FAF8F7/)
  assert.match(await (await request('/translations.svg')).text(), /<title>Translated: 73%<\/title>/)
  await request('/translation-status.svg')
  assert.equal(calls, 6)
})
