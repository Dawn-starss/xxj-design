import { userContextRequest } from './user-context.js'
import { HostToolError } from './errors.js'
import { collectResponse, readVerifiedImage, resolveSelection } from './vision-understanding.js'

const MAX_REVIEW_TEXT_BYTES = 64 * 1024
const MAX_REVIEW_REQUEST_BYTES = 256 * 1024
const MAX_FINDINGS = 8
const MAX_LOCATOR_LENGTH = 160

const SYSTEM_INSTRUCTION = [
  '你是商品详情长图的视觉审稿者。',
  '只检查这张完整详情页图像，不要推断图像以外的商品事实。',
  '检查商品是否被错误遮挡或裁切、文字是否可读且与提供的已确认事实冲突、版面是否存在明显重叠/错位/空白异常；结合页面版式参数和每个区块的模块几何逐段核对。',
  '只输出一个 JSON 对象，不要 Markdown、解释或代码块。',
  '对象必须为 {"verdict":"clear"|"issues","findings":[{"severity":"warning"|"error","finding":"..."}]}。',
  '没有问题时 verdict 为 clear 且 findings 必须为空；发现任何问题时 verdict 为 issues 且 findings 至少一项。',
  '最多 8 条；finding 用简短中文描述可观察到的问题。若问题位于具体区块，可附带可选定位字段 sectionId（使用输入列出的 sectionId）和/或 region（页面区域，如 top / middle / bottom / left / right）；这两个字段仅用于定位，不得包含额外身份或事实。',
  '不得给出改写事实、营销断言或外部链接。',
].join('\n')

function adapterError(code, message) {
  return new HostToolError(code, message)
}

function extractJsonObject(text) {
  if (typeof text !== 'string' || Buffer.byteLength(text, 'utf8') > MAX_REVIEW_TEXT_BYTES) {
    throw adapterError('INVALID_OUTPUT', 'Detail-page review response is empty or exceeds the 64 KiB limit')
  }
  let value
  try {
    value = JSON.parse(text.trim())
  } catch {
    throw adapterError('INVALID_OUTPUT', 'Detail-page review must be one JSON object')
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || Object.keys(value).sort().join(',') !== 'findings,verdict') {
    throw adapterError('INVALID_OUTPUT', 'Detail-page review returned an unexpected object shape')
  }
  return value
}

function parseOptionalLocator(value) {
  if (value === undefined) return undefined
  if (typeof value !== 'string') throw adapterError('INVALID_OUTPUT', 'Detail-page review finding is invalid')
  const trimmed = value.trim()
  if (!trimmed || trimmed.length > MAX_LOCATOR_LENGTH) {
    throw adapterError('INVALID_OUTPUT', 'Detail-page review finding is invalid')
  }
  return trimmed
}

/** Parse a bounded vision verdict; identity and page hash are always host-owned. */
export function parseDetailPageReview(text) {
  const value = extractJsonObject(text)
  if (!['clear', 'issues'].includes(value.verdict) || !Array.isArray(value.findings)
    || value.findings.length > MAX_FINDINGS) {
    throw adapterError('INVALID_OUTPUT', 'Detail-page review verdict or findings are invalid')
  }
  const seen = new Set()
  const findings = value.findings.map((finding) => {
    if (!finding || typeof finding !== 'object' || Array.isArray(finding)) {
      throw adapterError('INVALID_OUTPUT', 'Detail-page review finding is invalid')
    }
    const keys = Object.keys(finding)
    const allowedKeys = new Set(['finding', 'severity', 'sectionId', 'region'])
    if (!keys.includes('finding') || !keys.includes('severity') || keys.some((key) => !allowedKeys.has(key))
      || !['warning', 'error'].includes(finding.severity)
      || typeof finding.finding !== 'string' || !finding.finding.trim() || finding.finding.length > 500) {
      throw adapterError('INVALID_OUTPUT', 'Detail-page review finding is invalid')
    }
    const message = finding.finding.trim()
    if (seen.has(message)) throw adapterError('INVALID_OUTPUT', 'Detail-page review findings must be distinct')
    seen.add(message)
    const sectionId = parseOptionalLocator(finding.sectionId)
    const region = parseOptionalLocator(finding.region)
    return {
      severity: finding.severity,
      message,
      ...(sectionId === undefined ? {} : { sectionId }),
      ...(region === undefined ? {} : { region }),
    }
  })
  if ((value.verdict === 'clear') !== (findings.length === 0)) {
    throw adapterError('INVALID_OUTPUT', 'Detail-page review verdict conflicts with its findings')
  }
  return { verdict: value.verdict, findings }
}

function formatFactLine(fact) {
  const source = typeof fact.source === 'string' && fact.source.trim() ? fact.source.trim() : '未标注'
  const refs = Array.isArray(fact.evidenceRefs)
    ? fact.evidenceRefs.filter((ref) => typeof ref === 'string' && ref.trim().length > 0).map((ref) => ref.trim())
    : []
  return '- ' + fact.key + '：' + fact.value
    + '（来源：' + source + '；证据：' + (refs.length > 0 ? refs.join(', ') : '无') + '）'
}

function formatRect(rect) {
  if (!rect || typeof rect !== 'object') return '未提供'
  return 'x=' + rect.x + ',y=' + rect.y + ',width=' + rect.width + ',height=' + rect.height
}

function formatSafeArea(area) {
  if (!area || typeof area !== 'object') return '未提供'
  return 'left=' + area.left + ',top=' + area.top + ',right=' + area.right + ',bottom=' + area.bottom
}

function formatSection(section, index) {
  const order = section?.order ?? index + 1
  const sectionId = section?.assetId ?? section?.sectionId ?? ('section-' + order)
  const lines = [
    '#' + order + ' sectionId=' + sectionId
      + '；模块=' + (section?.moduleId ?? '未提供')
      + '；版式=' + (section?.layoutId ?? '未提供')
      + '；几何 top=' + (section?.top ?? '未提供') + ' height=' + (section?.height ?? '未提供')
      + '；内容哈希=' + (section?.contentHash ?? '未提供')
      + (section?.factHash ? '；事实哈希=' + section.factHash : ''),
  ]
  const image = section?.image
  if (image && typeof image === 'object') {
    lines.push('  图片几何：fit=' + image.fit
      + '；slot=(' + formatRect(image.slot) + ')'
      + '；rendered=' + image.renderedWidth + '×' + image.renderedHeight + '@' + image.left + ',' + image.top
      + '；source=' + image.sourceWidth + '×' + image.sourceHeight
      + '；crop=' + (image.crop ? '(' + formatRect(image.crop) + ')' : '无'))
  }
  const facts = Array.isArray(section?.facts) ? section.facts : []
  lines.push(facts.length > 0
    ? '  本节事实：\n' + facts.map((fact) => '  ' + formatFactLine(fact)).join('\n')
    : '  本节事实：- （无）')
  return lines.join('\n')
}

function buildReviewRequest({ state, page }) {
  const analysis = state.productionRun?.productAnalyses?.find((item) => item.productId === page.productId)
  const facts = (Array.isArray(analysis?.facts) ? analysis.facts : []).filter((fact) => fact
    && typeof fact.key === 'string' && typeof fact.value === 'string'
    && fact.value.trim() && fact.confidence === 'high'
    && fact.requiresUserConfirmation !== true
    && fact.source !== 'inferred' && fact.source !== 'reference')
  const sections = Array.isArray(page.sections) ? page.sections : []
  const layout = page.layout && typeof page.layout === 'object' ? page.layout : undefined
  return [
    '任务：' + state.taskId,
    userContextRequest({ ...state, productId: page.productId }),
    '产品：' + page.productId,
    '平台：' + page.platform + '；地区：' + page.region + '；语言：' + page.language,
    '页面尺寸：' + page.width + '×' + page.height,
    '页面哈希：' + page.outputHash,
    '页面内容哈希：' + page.contentHash,
    layout
      ? '页面版式参数：margin=' + layout.margin + '；gap=' + layout.gap
        + '；titleFontSize=' + layout.titleFontSize + '；bodyFontSize=' + layout.bodyFontSize
        + '；safeArea=(' + formatSafeArea(layout.safeArea) + ')'
      : '页面版式参数：未提供',
    '页面段数：' + sections.length,
    '',
    '页面区块与模块几何（按页面顺序；finding 可用 sectionId 定位到下列区块）：',
    sections.length > 0 ? sections.map((section, index) => formatSection(section, index)).join('\n') : '- （未提供区块证据）',
    '',
    '已确认商品事实（来自任务分析，只用于检查页面文字是否冲突；不要推断、补全或建议新增其他事实）：',
    facts.length ? facts.map(formatFactLine).join('\n') : '- （暂无已确认事实）',
    '',
    '请检查随附的这一张完整页面图像，并严格按 JSON 格式作答。',
  ].join('\n')
}

/** Creates a current-session visual reviewer for frozen, hash-verified detail pages. */
export function createSessionDetailPageReviewAdapter({ ctx, agent, signal, purpose = 'detail-page-visual-review' } = {}) {
  const llm = ctx?.llm
  const attachments = ctx?.attachments
  if (typeof llm?.prepareCall !== 'function' || typeof llm?.resolveModelInfo !== 'function'
    || typeof attachments?.saveImage !== 'function') return undefined

  return {
    id: 'dsh-current-session-detail-page-review',
    async review({ state, page }, context = {}) {
      const callSignal = context.signal ?? signal
      if (callSignal?.aborted) throw adapterError('ABORTED', 'Detail-page review was cancelled')
      if (!state?.requirements?.authorization?.privacyAcknowledged) {
        throw adapterError('AUTHORIZATION_REQUIRED', 'An acknowledged image-processing choice is required for visual review')
      }
      if (!page || typeof page.productId !== 'string' || typeof page.outputPath !== 'string'
        || typeof page.outputHash !== 'string' || !/^[a-f0-9]{64}$/.test(page.outputHash)
        || typeof page.contentHash !== 'string' || !/^[a-f0-9]{64}$/.test(page.contentHash)
        || !Array.isArray(page.sections) || page.sections.length === 0) {
        throw adapterError('INVALID_INPUT', 'Detail-page review requires frozen page evidence with content hash and sections')
      }
      const requestText = SYSTEM_INSTRUCTION + '\n\n' + buildReviewRequest({ state, page })
      if (Buffer.byteLength(requestText, 'utf8') > MAX_REVIEW_REQUEST_BYTES) {
        throw adapterError('INVALID_INPUT', 'Detail-page review request exceeds the 256 KiB limit without truncation')
      }
      const selection = await resolveSelection(ctx, agent ?? context.agent)
      if (!selection) throw adapterError('MODEL_UNAVAILABLE', 'No current-session language model selection is available')
      let modelInfo
      try {
        modelInfo = await llm.resolveModelInfo(selection.provider, selection.model, callSignal)
      } catch (error) {
        if (error?.name === 'AbortError' || callSignal?.aborted) throw adapterError('ABORTED', 'Detail-page review was cancelled')
        throw adapterError('MODEL_UNAVAILABLE', 'The current-session vision model could not be resolved')
      }
      if (!modelInfo?.inputModalities?.includes('image')) {
        throw adapterError('UNSUPPORTED_MODEL', 'The selected language model does not support image input')
      }
      const image = await readVerifiedImage({
        id: 'detail-page-' + page.outputHash.slice(0, 20),
        path: page.outputPath,
        hash: page.outputHash,
      })
      let prepared
      try {
        prepared = await llm.prepareCall({ ...selection }, callSignal)
      } catch (error) {
        if (error?.name === 'AbortError' || callSignal?.aborted) throw adapterError('ABORTED', 'Detail-page review was cancelled')
        throw adapterError('MODEL_UNAVAILABLE', 'The current-session vision call could not be prepared')
      }
      if (!prepared || typeof prepared.stream !== 'function') {
        throw adapterError('SERVICE_UNAVAILABLE', 'The session vision call could not be streamed')
      }
      if (prepared.inputModalities && !prepared.inputModalities.includes('image')) {
        throw adapterError('UNSUPPORTED_MODEL', 'The prepared language model call does not support image input')
      }
      let attachment
      try {
        attachment = await attachments.saveImage({ data: image.data, mediaType: image.mediaType, name: image.id })
      } catch (error) {
        if (error?.name === 'AbortError' || callSignal?.aborted) throw adapterError('ABORTED', 'Detail-page review was cancelled')
        throw adapterError('ATTACHMENT_ERROR', 'Detail page could not be attached for visual review')
      }
      if (!attachment || typeof attachment !== 'object') {
        throw adapterError('ATTACHMENT_ERROR', 'DSH returned an invalid page attachment')
      }
      const text = await collectResponse(prepared, {
        provider: selection.provider,
        model: selection.model,
        messages: [{
          role: 'user',
          content: [
            { type: 'text', text: requestText },
            { type: 'image', attachment },
          ],
        }],
        signal: callSignal,
        sessionId: (agent ?? context.agent ?? ctx.exec?.agent)?.sessionId,
        purpose,
      }, callSignal)
      const parsed = parseDetailPageReview(text)
      const sectionsById = new Map(page.sections.map((section, index) => [
        String(section.assetId ?? section.sectionId ?? ('section-' + (section.order ?? index + 1))), section,
      ]))
      const issues = parsed.findings.map((finding) => {
        if (finding.sectionId && !sectionsById.has(finding.sectionId)) {
          throw adapterError('INVALID_OUTPUT', 'Detail-page review finding references an unknown sectionId')
        }
        const locatorParts = [
          finding.sectionId ? 'sectionId=' + finding.sectionId : '',
          finding.region ? 'region=' + finding.region : '',
        ].filter(Boolean)
        const matchedSection = finding.sectionId ? sectionsById.get(finding.sectionId) : undefined
        return {
          severity: finding.severity,
          code: 'detail-page-visual-finding',
          message: (locatorParts.length > 0 ? '[' + locatorParts.join('; ') + '] ' : '') + finding.message,
          ...(matchedSection?.assetId ? { assetId: matchedSection.assetId } : {}),
        }
      })
      return {
        productId: page.productId,
        pageHash: page.outputHash,
        status: parsed.verdict === 'clear' ? 'passed' : 'needs-human',
        issues,
        checkedAt: new Date().toISOString(),
        reviewer: 'vision-ai',
      }
    },
  }
}
