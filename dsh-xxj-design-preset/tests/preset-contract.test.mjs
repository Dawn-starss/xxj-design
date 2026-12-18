import assert from 'node:assert/strict'
import test from 'node:test'
import { existsSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))
const read = (path) => readFileSync(new URL('../' + path, import.meta.url), 'utf8')
const manifest = JSON.parse(read('package.json'))

test('preset bundle declares one standard-compatible enhanced preset', () => {
  assert.equal(manifest.type, 'module')
  assert.equal(manifest.dsh.bundle.patch, './cordis.patch.yml')
  assert.equal(manifest.exports['./icon'], './icon.svg')
  for (const path of manifest.files) {
    assert.equal(existsSync(new URL('../' + path, import.meta.url)), true, path + ' must exist')
  }
  const patch = read('cordis.patch.yml')
  assert.match(patch, /id: preset-xxj-design/)
  assert.match(patch, /name: '@deepseek-ai\/dsh-agent-preset'/)
  assert.match(patch, /id: xxj-design/)
  assert.match(patch, /name: 商品页设计/)
  assert.match(patch, /You are a coding agent powered by the \{\{model\}\} model\./)
  assert.doesNotMatch(patch, /complete: true/)
  assert.doesNotMatch(patch, /dsh-xxj-design-host/)
})

test('enhanced preset retains every standard tool group and configuration', () => {
  const patch = read('cordis.patch.yml')
  const required = [
    '@deepseek-ai/dsh-persona',
    '@deepseek-ai/dsh-agent-instructions',
    '@deepseek-ai/dsh-time-context',
    '@deepseek-ai/dsh-tool-bash',
    '@deepseek-ai/dsh-tool-pwsh',
    '@deepseek-ai/dsh-tool-fs',
    '@deepseek-ai/dsh-tool-fs-search',
    '@deepseek-ai/dsh-tool-jobs',
    '@deepseek-ai/dsh-tool-schedule',
    '@deepseek-ai/dsh-skill-filesystem',
    '@deepseek-ai/dsh-tool-skill',
    '@deepseek-ai/dsh-command-goal',
    '@deepseek-ai/dsh-tool-goal',
    '@deepseek-ai/dsh-plan-mode',
    '@deepseek-ai/dsh-compaction-basic',
    '@deepseek-ai/dsh-command-compact',
    '@deepseek-ai/dsh-compaction-tool-result-pruner',
    '@deepseek-ai/dsh-tool-subagent-control',
    '@deepseek-ai/dsh-tool-subagent',
    '@deepseek-ai/dsh-workflow-ptc',
    '@deepseek-ai/dsh-tool-workflow',
    '@deepseek-ai/dsh-tool-ask-user',
    '@deepseek-ai/dsh-tool-todo',
    '@deepseek-ai/dsh-tool-web',
    '@deepseek-ai/dsh-tool-present',
    '@deepseek-ai/dsh-tool-office',
    '@deepseek-ai/dsh-plugin-manager/tools',
    '@deepseek-ai/dsh-plugin-market/tools',
  ]
  for (const name of required) assert.ok(patch.includes("name: '" + name + "'"), name + ' must be retained')
  assert.match(patch, /disabled: !!js process\.platform === 'win32'/)
  assert.match(patch, /disabled: !!js process\.platform !== 'win32'/)
  assert.match(patch, /applyPatch: false/)
  assert.match(patch, /sampleOverCapGlobResults: false/)
  assert.match(patch, /allowParallelInProgress: true/)
  assert.match(patch, /searchTimeoutMs: 60000/)
  assert.match(patch, /toolName: subagent_fork/)
})

test('canonical skill is owned and packaged by the Host, not the preset', () => {
  assert.equal(existsSync(new URL('../skills', import.meta.url)), false)
  const hostPackage = JSON.parse(readFileSync(new URL('../../dsh-xxj-design-host/package.json', import.meta.url), 'utf8'))
  assert.ok(hostPackage.files.includes('product-page-skill.js'))
  assert.ok(hostPackage.files.includes('skills/product-page-designer/SKILL.md'))
  assert.ok(hostPackage.files.includes('skills/product-page-designer/references/current-capabilities.md'))
  const skill = readFileSync(new URL('../../dsh-xxj-design-host/skills/product-page-designer/SKILL.md', import.meta.url), 'utf8')
  assert.match(skill, /^---\r?\n/)
  assert.match(skill, /name: product-page-designer/)
  assert.match(skill, /description: .+/)
  assert.match(skill, /mock、历史证据和静态检查/)
  assert.match(skill, /不得直接编辑真实任务/)
  assert.match(skill, /使用 DSH 原生 `ask_user_question`/)
  assert.match(skill, /`update_agent_task` 保存需求与补充内容/)
  assert.match(skill, /userInput\.notes.*userInput\.facts/)
  assert.doesNotMatch(skill, /ask_agent_user_once|submit_agent_user_answers|load_product_page_designer/)
  const capabilities = readFileSync(new URL('../../dsh-xxj-design-host/skills/product-page-designer/references/current-capabilities.md', import.meta.url), 'utf8')
  assert.match(capabilities, /商品理解/)
  assert.match(capabilities, /Qwen-Image-2\.1 整图参考直出/)
  assert.match(capabilities, /十个模型可见业务工具/)
  assert.match(capabilities, /原生提问与原生技能入口/)
})

test('preset locales expose complete display metadata', () => {
  for (const language of ['en', 'zh']) {
    const locale = JSON.parse(read('locale/' + language + '.json'))
    assert.ok(locale.meta.title)
    assert.ok(locale.meta.description)
    assert.equal(locale.meta.detail, 'docs/DETAIL.md')
  }
  assert.ok(root.replace(/[\\/]$/, '').endsWith('dsh-xxj-design-preset'))
})
