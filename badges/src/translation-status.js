import { widgetThemes } from './widget-theme.js'
import { text, icon } from './render.js'

export const crowdinApiBase = 'https://api.crowdin.com/api/v2/projects'

const columns = 4
const cellWidth = 166
const cellHeight = 22
const rowPitch = 27
// Shorten Crowdin's longest language names so they fit a cell.
const abbreviations = [['United Kingdom', 'UK'], ['United States', 'US']]
const gridTop = 92
const pageSize = 500

const isCount = value => Number.isSafeInteger(value) && value >= 0

async function crowdinJson(url, token, fetch) {
  const response = await fetch(url, {
    headers: {
      Accept: 'application/json',
      Authorization: `Bearer ${token}`,
      'User-Agent': 'opentubex-badges'
    },
    signal: AbortSignal.timeout(10000)
  })
  if (!response.ok) throw new Error(`Crowdin status ${response.status}`)
  return response.json()
}

// Crowdin API v2 requires a read-only personal access token (CROWDIN_TOKEN) and
// the numeric project ID (CROWDIN_PROJECT_ID).
export async function translationStatus(env, fetch) {
  const token = env.CROWDIN_TOKEN
  const projectId = env.CROWDIN_PROJECT_ID ? String(env.CROWDIN_PROJECT_ID).trim() : ''
  if (!token || !/^\d+$/.test(projectId)) throw new Error('Missing Crowdin configuration')
  const project = await crowdinJson(`${crowdinApiBase}/${projectId}`, token, fetch)
  if (!Array.isArray(project?.data?.targetLanguages)) throw new Error('Invalid Crowdin project')
  const names = new Map()
  for (const language of project.data.targetLanguages) {
    if (typeof language?.id === 'string' && language.id && typeof language?.name === 'string' && language.name && language.name.length <= 64) {
      names.set(language.id, language.name)
    }
  }
  const languages = []
  for (let page = 0; page < 10; page++) {
    const offset = page * pageSize
    const progress = await crowdinJson(`${crowdinApiBase}/${projectId}/languages/progress?limit=${pageSize}&offset=${offset}`, token, fetch)
    if (!Array.isArray(progress?.data)) throw new Error('Invalid Crowdin progress')
    for (const item of progress.data) {
      const entry = item?.data
      const languageId = entry?.languageId
      const total = entry?.phrases?.total
      const translated = entry?.phrases?.translated
      const name = typeof languageId === 'string' ? (names.get(languageId) ?? languageId) : ''
      if (!name || name.length > 64 || !isCount(total) || !isCount(translated) || translated > total) {
        throw new Error('Invalid Crowdin progress')
      }
      languages.push({ name, total, translated })
    }
    if (progress.data.length < pageSize) break
    if (page === 9) throw new Error('Crowdin pagination exceeded limit')
  }
  if (!languages.length) throw new Error('No Crowdin languages')
  return languages.sort((a, b) => a.name.localeCompare(b.name, 'en'))
}

// Round down so an almost finished language never shows 100%.
const percent = (translated, total) => total ? Math.floor(translated / total * 100) : 0

export const overallTranslationPercent = languages =>
  percent(languages.reduce((sum, { translated }) => sum + translated, 0), languages.reduce((sum, { total }) => sum + total, 0))

function fit(value, maxWidth, size, weight) {
  if (text(value, 0, 0, size, weight).width <= maxWidth) return value
  let shortened = value
  while (shortened && text(`${shortened.trimEnd()}…`, 0, 0, size, weight).width > maxWidth) shortened = shortened.slice(0, -1)
  return `${shortened.trimEnd()}…`
}

export function renderTranslationStatus(languages, theme = 'dark') {
  const palette = widgetThemes[theme]
  const label = (value, x, y, size = 13, weight = 'Medium', color = palette.muted) => text(value, x, y, size, weight, color).svg
  const strings = languages ? Math.max(...languages.map(language => language.total)) : 0
  const overall = languages ? overallTranslationPercent(languages) : 0
  const title = languages ? `Translation status: ${overall}% translated into ${languages.length} languages` : 'Translation status: Unavailable'
  let content = icon('translate', 26, 24, palette.accent, 22) + label('Translations', 60, 43, 21, 'SemiBold', palette.foreground)
  content += label(languages ? `${strings.toLocaleString('en-US')} strings in ${languages.length} languages on Crowdin` : 'Crowdin', 26, 70)
  const count = languages ? `${overall}% translated` : 'Unavailable'
  const countText = text(count, 0, 0, 16, 'SemiBold', palette.countText)
  content += `<rect x="${690 - countText.width}" y="24" width="${countText.width + 24}" height="34" rx="10" fill="${palette.countBackground}"/>`
  content += label(count, 702 - countText.width, 46, 16, 'SemiBold', palette.countText)
  let height = 132
  if (languages) {
    languages.forEach(({ name, total, translated }, index) => {
      const x = 26 + (index % columns) * (cellWidth + 8)
      const y = gridTop + Math.floor(index / columns) * rowPitch
      const value = `${percent(translated, total)}%`
      const valueWidth = text(value, 0, 0, 11, 'Medium').width
      const progress = total ? translated / total * cellWidth : 0
      const shape = `x="${x}" y="${y}" width="${cellWidth}" height="${cellHeight}" rx="6"`
      content += `<clipPath id="cell${index}"><rect ${shape}/></clipPath><rect ${shape} fill="${palette.cell}"/>`
      if (progress) content += `<rect x="${x}" y="${y}" width="${progress.toFixed(2)}" height="${cellHeight}" fill="${palette.accent}" fill-opacity=".3" clip-path="url(#cell${index})"/>`
      content += `<rect x="${x + .5}" y="${y + .5}" width="${cellWidth - 1}" height="${cellHeight - 1}" rx="5.5" fill="none" stroke="${palette.border}" stroke-opacity=".8"/>`
      const shortName = abbreviations.reduce((result, [long, short]) => result.replace(long, short), name)
      content += label(fit(shortName, cellWidth - valueWidth - 20, 12, 'Medium'), x + 8, y + 15, 12, 'Medium', palette.foreground)
      content += label(value, x + cellWidth - 8 - valueWidth, y + 15, 11)
    })
    height = gridTop + Math.ceil(languages.length / columns) * rowPitch - rowPitch + cellHeight + 26
  } else {
    content += label('Translation status is temporarily unavailable', 26, 108, 15)
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" width="740" height="${height}" viewBox="0 0 740 ${height}" role="img" aria-label="${title}"><title>${title}</title><desc>Share of source strings translated into each language on Crowdin.</desc><defs><linearGradient id="ocean" x2="1" y2="1"><stop stop-color="${palette.backgroundStart}"/><stop offset="1" stop-color="${palette.backgroundEnd}"/></linearGradient></defs><rect x=".5" y=".5" width="739" height="${height - 1}" rx="12" fill="url(#ocean)" stroke="${palette.border}" stroke-opacity=".65"/>${content}</svg>`
}
