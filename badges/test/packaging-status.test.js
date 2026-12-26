import { test } from 'node:test'
import assert from 'node:assert/strict'
import { packagingStatus, renderPackagingStatus } from '../src/packaging-status.js'

const load = data => packagingStatus({}, async () => Response.json(data))

test('each repository shows its most current comparable package', async () => {
  const repositories = await load([
    { repo: 'vaur', version: '0.39.0', status: 'outdated' },
    { repo: 'vaur', version: '0.39.1', status: 'unique' },
    { repo: 'vaur', version: '0.37.4.r15.g02d0717ed', status: 'rolling' },
    { repo: 'nix_unstable', version: '0.38.0', status: 'outdated' },
    { repo: 'aur', version: '0.39.1', status: 'newest' },
    { repo: 'aur', version: '0.39.0', status: 'outdated' }
  ])
  assert.deepEqual(repositories, [
    { name: 'AUR', version: '0.39.1', outdated: false },
    { name: 'Nix unstable', version: '0.38.0', outdated: true },
    { name: 'VAUR', version: '0.39.1', outdated: false }
  ])
  assert.match(renderPackagingStatus(repositories), /<title>Packaging status: AUR 0.39.1, Nix unstable 0.38.0 \(outdated\), VAUR 0.39.1<\/title>/)
})

test('unusable Repology data is rejected instead of rendered', async () => {
  for (const data of [{}, [], [{ repo: 'aur', version: 1, status: 'newest' }], [{ repo: 'aur', version: '1-git', status: 'rolling' }]]) {
    await assert.rejects(load(data))
  }
  assert.match(renderPackagingStatus(null), /<title>Packaging status: Unavailable<\/title>/)
})
