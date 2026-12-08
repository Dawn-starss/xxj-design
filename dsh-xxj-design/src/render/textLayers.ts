export interface TextOverlayInput {
  width: number
  height: number
  role: string
  headline?: string
  subline?: string
}

export function escapeXml(value: string): string {
  return value.replace(/[<>&"']/g, (character) => {
    if (character === '<') return '&lt;'
    if (character === '>') return '&gt;'
    if (character === '&') return '&amp;'
    if (character === '"') return '&quot;'
    return '&apos;'
  })
}

export function wrapText(value: string, maxCharacters: number): string[] {
  const characters = Array.from(value.trim())
  if (characters.length === 0) return []
  const lines: string[] = []
  for (let index = 0; index < characters.length; index += maxCharacters) {
    lines.push(characters.slice(index, index + maxCharacters).join(''))
  }
  return lines
}

function transparentSvg(width: number, height: number): string {
  return '<svg xmlns="http://www.w3.org/2000/svg" width="' + width + '" height="' + height + '" viewBox="0 0 ' + width + ' ' + height + '"></svg>'
}

export function buildTextOverlay(input: TextOverlayInput): Buffer {
  if (input.role === 'white-background' || (!input.headline && !input.subline)) {
    return Buffer.from(transparentSvg(input.width, input.height))
  }
  const fontSize = Math.max(28, Math.round(input.width * 0.045))
  const sublineSize = Math.max(18, Math.round(input.width * 0.022))
  const panelX = Math.round(input.width * 0.05)
  const panelY = Math.round(input.height * 0.045)
  const panelWidth = Math.round(input.width * 0.9)
  const panelHeight = Math.round(input.height * 0.17)
  const textX = Math.round(input.width * 0.075)
  const headlineY = panelY + Math.round(fontSize * 1.15)
  const maxCharacters = Math.max(8, Math.floor((input.width * 0.85) / (fontSize * 1.05)))
  const headlineLines = input.headline ? wrapText(input.headline, maxCharacters).slice(0, 2) : []
  const sublineLines = input.subline ? wrapText(input.subline, Math.max(12, Math.floor(maxCharacters * 1.35))).slice(0, 1) : []
  const headlineSvg = headlineLines.map((line, index) => {
    const y = headlineY + index * Math.round(fontSize * 1.18)
    return '<text x="' + textX + '" y="' + y + '" font-family="Microsoft YaHei, PingFang SC, sans-serif" font-size="' + fontSize + '" font-weight="700" fill="#1f2933">' + escapeXml(line) + '</text>'
  }).join('')
  const sublineY = headlineY + headlineLines.length * Math.round(fontSize * 1.18) + Math.round(sublineSize * 0.25)
  const sublineSvg = sublineLines.map((line) => {
    return '<text x="' + textX + '" y="' + sublineY + '" font-family="Microsoft YaHei, PingFang SC, sans-serif" font-size="' + sublineSize + '" font-weight="400" fill="#52606d">' + escapeXml(line) + '</text>'
  }).join('')
  const svg = [
    '<svg xmlns="http://www.w3.org/2000/svg" width="' + input.width + '" height="' + input.height + '" viewBox="0 0 ' + input.width + ' ' + input.height + '">',
    '<rect x="' + panelX + '" y="' + panelY + '" width="' + panelWidth + '" height="' + panelHeight + '" rx="' + Math.round(input.width * 0.018) + '" fill="#ffffff" opacity="0.92"/>',
    headlineSvg,
    sublineSvg,
    '</svg>',
  ].join('')
  return Buffer.from(svg)
}
