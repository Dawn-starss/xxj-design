/**
 * D4 polish loop.
 *
 * Reviews generated assets, regenerates only the assets named by the vision
 * reviewer, and returns at most two rounds of structured evidence. The loop is
 * deliberately pure: the caller supplies `review` and `regenerate` callbacks, so
 * the same control flow is testable without a live model or ComfyUI.
 */

const MAX_FINDINGS_PER_ROUND = 3

function mergeById(current, incoming) {
  const merged = [...current]
  for (const item of incoming) {
    const index = merged.findIndex((entry) => entry.assetId === item.assetId)
    if (index >= 0) merged[index] = item
    else merged.push(item)
  }
  return merged
}

export async function runPolishLoop({ assets, routes = [], review, regenerate, maxRounds = 2 }) {
  if (!Array.isArray(assets) || assets.length === 0) throw new Error('Polish loop requires generated assets')
  if (typeof review !== 'function' || typeof regenerate !== 'function') throw new Error('Polish loop requires review and regenerate callbacks')
  if (!Number.isSafeInteger(maxRounds) || maxRounds < 1 || maxRounds > 2) throw new Error('Polish maxRounds must be 1 or 2')
  let currentAssets = [...assets]
  let currentRoutes = [...routes]
  const findings = []
  let polishRounds = 0
  let accepted = true

  for (let round = 1; round <= maxRounds; round += 1) {
    const roundFindings = []
    let reviewed = 0
    for (const asset of currentAssets) {
      if (asset.role === 'white-background') continue
      let result
      try {
        result = await review(asset)
      } catch {
        // A failed visual review must not replace deterministic gates.
        continue
      }
      reviewed += 1
      for (const finding of result?.findings ?? []) {
        roundFindings.push({
          round,
          assetId: asset.assetId,
          issue: finding.issue,
          instruction: finding.instruction,
        })
        if (roundFindings.length >= MAX_FINDINGS_PER_ROUND) break
      }
      if (roundFindings.length >= MAX_FINDINGS_PER_ROUND) break
    }
    if (reviewed === 0) {
      return {
        assets: currentAssets,
        routes: currentRoutes,
        polish: findings.length > 0
          ? { polishRounds, polishFindings: findings, polishAccepted: false }
          : undefined,
      }
    }
    findings.push(...roundFindings)
    polishRounds = round
    if (roundFindings.length === 0) {
      accepted = true
      break
    }
    if (round === maxRounds) {
      accepted = false
      break
    }
    const affected = [...new Set(roundFindings.map((finding) => finding.assetId))]
    const revisions = new Map()
    for (const finding of roundFindings) {
      const list = revisions.get(finding.assetId) ?? []
      list.push(finding.instruction)
      revisions.set(finding.assetId, [...new Set(list)])
    }
    const revised = await regenerate({ assetIds: affected, revisions, round })
    currentAssets = mergeById(currentAssets, revised?.assets ?? [])
    currentRoutes = mergeById(currentRoutes, revised?.routes ?? [])
  }

  return {
    assets: currentAssets,
    routes: currentRoutes,
    polish: { polishRounds, polishFindings: findings, polishAccepted: accepted },
  }
}
