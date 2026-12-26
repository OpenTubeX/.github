import { overallTranslationPercent, translationStatus } from './translation-status.js'

const REPO = '/repos/OpenTubeX/OpenTubeX'

async function github(path, env, fetch) {
  const response = await fetch(`https://api.github.com${path}`, {
    headers: {
      Accept: 'application/vnd.github+json',
      'User-Agent': 'opentubex-badges',
      'X-GitHub-Api-Version': '2026-03-10',
      ...(env.GITHUB_TOKEN ? { Authorization: `Bearer ${env.GITHUB_TOKEN}` } : {})
    },
    signal: AbortSignal.timeout(10000)
  })
  if (!response.ok) throw new Error(`GitHub status ${response.status}: ${(await response.text()).slice(0, 200)}`)
  return response.json()
}

function compareVersions(a, b) {
  const left = a.split('.').map(Number)
  const right = b.split('.').map(Number)
  for (let i = 0; i < Math.max(left.length, right.length); i++) {
    const difference = (left[i] ?? 0) - (right[i] ?? 0)
    if (difference) return difference
  }
  return 0
}

export function metric(count) {
  const units = ['', 'k', 'M', 'G']
  let i = 0
  while (count >= 999.5 && i < units.length - 1) {
    count /= 1000
    i++
  }
  return `${i && count < 10 ? Math.round(count * 10) / 10 : Math.round(count)}${units[i]}`
}

// shields.io's shared GitHub token pool runs dry, so GitHub data is fetched directly.
// Set GITHUB_TOKEN to a fine-grained token with public read-only access.
export const githubSources = {
  async release(env, fetch) {
    return { message: (await github(`${REPO}/releases/latest`, env, fetch)).tag_name }
  },
  async downloads(env, fetch) {
    let total = 0
    for (let page = 1; ; page++) {
      const releases = await github(`${REPO}/releases?per_page=100&page=${page}`, env, fetch)
      for (const release of releases) for (const asset of release.assets) total += asset.download_count
      if (releases.length < 100) return { message: metric(total) }
    }
  },
  async winget(env, fetch) {
    const entries = await github('/repos/microsoft/winget-pkgs/contents/manifests/o/OpenTubeX/OpenTubeX', env, fetch)
    const versions = entries.filter(entry => entry.type === 'dir' && /^\d+(\.\d+)*$/.test(entry.name)).map(entry => entry.name)
    if (!versions.length) throw new Error('No WinGet versions')
    return { message: `v${versions.sort(compareVersions).at(-1)}` }
  },
  async stars(env, fetch) {
    return { message: metric((await github(REPO, env, fetch)).stargazers_count) }
  },
  async license(env, fetch) {
    return { message: (await github(REPO, env, fetch)).license?.spdx_id }
  },
  async translations(env, fetch) {
    return { message: `${overallTranslationPercent(await translationStatus(env, fetch))}%` }
  }
}

export default {
  "build": "https://img.shields.io/github/actions/workflow/status/OpenTubeX/OpenTubeX/build.yml.json?branch=development",
  "e2e": "https://img.shields.io/github/actions/workflow/status/OpenTubeX/OpenTubeX/e2e.yml.json?branch=development",
  "codeql": "https://img.shields.io/github/actions/workflow/status/OpenTubeX/OpenTubeX/codeql.yml.json?branch=development",
  "copr": "https://img.shields.io/badge/dynamic/json.json?url=https%3A%2F%2Fcopr.fedorainfracloud.org%2Fapi_3%2Fpackage%3Fownername%3Dd3sox%26projectname%3Dopentubex%26packagename%3Dopentubex%26with_latest_build%3DTrue&query=%24.builds.latest.state",
  "scorecard": "https://img.shields.io/ossf-scorecard/github.com/OpenTubeX/OpenTubeX.json",
  "fluxer": "https://img.shields.io/badge/dynamic/json.json?url=https%3A%2F%2Fapi.fluxer.app%2Finvites%2FPHdJoM1G&query=%24.member_count&suffix=+members",
  "aur": "https://img.shields.io/aur/version/opentubex-bin.json"
}

export async function starHistory(env, fetch) {
  const weeks = []
  // GitHub returns at most 30 weeks per page, newest first.
  for (let page = 1; page <= 100; page++) {
    const batch = await github(`${REPO}/stargazers/history?per_page=30&page=${page}`, env, fetch)
    if (!Array.isArray(batch) || batch.length > 30 || batch.some(item =>
      !Number.isSafeInteger(item.week) || item.week < 0 || !Number.isSafeInteger(item.total) || item.total < 0)) {
      throw new Error('Invalid star history')
    }
    weeks.push(...batch)
    if (batch.length < 30) {
      let count = 0
      return weeks.reverse().map(({ week, total }) => ({ time: week * 1000, count: count += total }))
    }
  }
  throw new Error('Star history exceeds pagination limit')
}
