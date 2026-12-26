import { badgeFrame, icon, states, text } from './render.js'

const names = { aur: 'AUR', vaur: 'VAUR' }
const headerHeight = 32
const rowHeight = 26

// Repology also lists Git snapshots (rolling) and other versions it cannot compare; leave those out.
const comparable = ['newest', 'unique', 'devel', 'outdated']

export async function packagingStatus(env, fetch) {
  const response = await fetch('https://repology.org/api/v1/project/opentubex', {
    headers: { Accept: 'application/json', 'User-Agent': 'opentubex-badges' },
    signal: AbortSignal.timeout(10000)
  })
  if (!response.ok) throw new Error(`Repology status ${response.status}`)
  const packages = await response.json()
  if (!Array.isArray(packages)) throw new Error('Invalid Repology data')
  const repositories = new Map()
  for (const { repo, version, status } of packages) {
    if (!comparable.includes(status)) continue
    if (typeof repo !== 'string' || !repo || repo.length > 32 || typeof version !== 'string' || !version || version.length > 32) {
      throw new Error('Invalid Repology package')
    }
    const outdated = status === 'outdated'
    // A repository can carry several packages; one that is up to date is enough.
    if (repositories.has(repo) && (outdated || !repositories.get(repo).outdated)) continue
    const name = names[repo] ?? repo[0].toUpperCase() + repo.slice(1).replaceAll('_', ' ')
    repositories.set(repo, { name, version, outdated })
  }
  if (!repositories.size) throw new Error('No Repology packages')
  return [...repositories.values()].sort((a, b) => a.name.localeCompare(b.name, 'en'))
}

export function renderPackagingStatus(repositories) {
  const rows = (repositories ?? [{ name: 'Repology', version: 'Unavailable' }]).map(({ name, version, outdated }) => ({
    name,
    version,
    outdated,
    status: states[!repositories ? 'unknown' : outdated ? 'pending' : 'passing']
  }))
  const header = text('Packaging status', 36, 20.5)
  const nameWidth = Math.max(...rows.map(({ name }) => text(name, 0, 0).width))
  const valueWidth = Math.ceil(Math.max(...rows.map(({ version }) => text(version, 0, 0, 13, 'SemiBold').width)) + 42)
  const width = Math.ceil(Math.max(36 + header.width + 13, 12 + nameWidth + 13 + valueWidth))
  const split = width - valueWidth
  let content = icon('package', 12, 8, '#FF8478', 16) + header.svg
  rows.forEach(({ name, version, status }, index) => {
    const y = headerHeight + index * rowHeight
    content += `<rect x="${split}" y="${y}" width="${valueWidth}" height="${rowHeight}" fill="${status.background}"/>`
    content += `<path d="M0 ${y + .5}h${width}" stroke="#5C3330" stroke-opacity=".65"/>`
    content += text(name, 12, y + 17.5).svg
    content += `<g transform="translate(${split + 17} ${y + 13})" fill="none" stroke="${status.foreground}" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round">${status.symbol}</g>`
    content += text(version, split + 30, y + 17.5, 13, 'SemiBold', status.foreground).svg
  })
  const summary = rows.map(({ name, version, outdated }) => `${name} ${version}${outdated ? ' (outdated)' : ''}`).join(', ')
  return badgeFrame(repositories ? `Packaging status: ${summary}` : 'Packaging status: Unavailable', width, headerHeight + rows.length * rowHeight, content)
}
