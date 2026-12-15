import assert from 'node:assert/strict'
import test from 'node:test'
import { createHash } from 'node:crypto'
import { copyFile, lstat, mkdir, mkdtemp, readFile, readdir, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  importNativeAgentImages,
  loadNativeImageProvenance,
  loadNativeImageReference,
  saveNativeImageProvenance,
  validateNativeImageProvenance,
  verifyNativeImageReference,
} from '../native-attachment-intake.js'

const sharp = createRequire(join(dirname(fileURLToPath(import.meta.url)), '..', 'node_modules', 'dsh-xxj-design', 'package.json'))('sharp')
const sha256 = (data) => createHash('sha256').update(data).digest('hex')

async function imageBytes(format = 'png') {
  if (format === 'gif') {
    return sharp({ create: { width: 16, height: 12, channels: 3, background: '#AABBCC' } }).gif().toBuffer()
  }
  return sharp({ create: { width: 16, height: 12, channels: 3, background: '#AABBCC' } })[format]().toBuffer()
}

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'native-attachment-intake-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const root = join(directory, 'attachments')
  const stateDirectory = join(directory, 'state')
  await mkdir(root)
  await mkdir(stateDirectory)
  const counters = { saveImage: 0, readImage: 0, readImageRequest: 0 }
  const guard = {
    saveImage() { counters.saveImage += 1; throw new Error('saveImage must not be called') },
    readImage() { counters.readImage += 1; throw new Error('readImage must not be called') },
    readImageRequest() { counters.readImageRequest += 1; throw new Error('readImageRequest must not be called') },
  }
  return { directory, root, stateDirectory, counters, guard }
}

async function source(t, { root, guard, format = 'png', name = 'source' } = {}) {
  const data = await imageBytes(format)
  const path = join(root, name + '.' + (format === 'jpeg' ? 'jpg' : format))
  await writeFile(path, data)
  const ref = {
    attachmentId: 'sha256:' + sha256(data),
    sha256: sha256(data),
    mediaType: 'image/' + format,
    bytes: data.length,
    width: 16,
    height: 12,
  }
  return { data, path, ref }
}

function agentFor(refs, taskId = 'agent_task_fixture', sessionId = 'session-fixture') {
  return {
    taskId,
    session: {
      id: sessionId,
      async deriveMessages() {
        return [
          { role: 'assistant', content: [{ type: 'image', attachment: refs[0] }] },
          { role: 'user', content: [{ type: 'text', text: 'before' }, ...refs.map((ref) => ({ type: 'image', attachment: ref })), { type: 'image', attachment: { attachmentId: 'sha256:' + '0'.repeat(64), mediaType: 'image/png', bytes: 1, width: 1, height: 1, name: 'not-in-session' } }] },
        ]
      },
    },
  }
}

function attachmentsFor(root, sources, guard = {}) {
  return {
    ...guard,
    root,
    async imageHostPath(ref) {
      const found = sources.find((item) => item.ref.attachmentId === ref.attachmentId)
      if (!found) throw new Error('not found')
      return found.path
    },
  }
}

const inputFor = (source, id = 'source-image') => [{ id, attachmentId: source.ref.attachmentId }]

test('imports exact user image refs into deterministic private paths and persists validated provenance', async (t) => {
  const f = await fixture(t)
  const png = await source(t, f)
  const jpeg = await source(t, { ...f, format: 'jpeg', name: 'photo' })
  const gif = await source(t, { ...f, format: 'gif', name: 'animation' })
  const webp = await source(t, { ...f, format: 'webp', name: 'webp' })
  const sources = [png, jpeg, gif, webp]
  const attachments = attachmentsFor(f.root, sources, f.guard)
  const result = await importNativeAgentImages({
    images: sources.map((item, index) => ({ id: 'source-' + index, attachmentId: item.ref.attachmentId })),
    agent: agentFor(sources.map((item) => item.ref)), attachments, stateDirectory: f.stateDirectory,
  })
  t.after(result.cleanup)

  assert.deepEqual(result.images.map((image) => image.id), ['source-0', 'source-1', 'source-2', 'source-3'])
  assert.equal(new Set(result.images.map((image) => image.path)).size, 4)
  for (let index = 0; index < sources.length; index += 1) {
    const image = result.images[index]
    const stat = await lstat(image.path)
    assert.equal(stat.isFile(), true)
    assert.equal(stat.isSymbolicLink(), false)
    if (process.platform !== 'win32') assert.equal(stat.mode & 0o777, 0o600)
    assert.equal(stat.size, sources[index].data.length)
    assert.deepEqual(await readFile(image.path), sources[index].data)
    const prefix = String(index + 1).padStart(2, '0') + '-' + sources[index].ref.sha256 + '.'
    assert.ok(image.path.endsWith(prefix + (sources[index].ref.mediaType === 'image/jpeg' ? 'jpg' : sources[index].ref.mediaType.slice(6))))
    assert.ok(image.path.startsWith(join(f.stateDirectory, 'session-source')))
  }

  assert.deepEqual(result.references, sources.map((item, index) => ({
    id: 'source-' + index,
    attachmentId: item.ref.attachmentId,
    sourceHash: sha256(item.data),
    mediaType: item.ref.mediaType,
    bytes: item.ref.bytes,
    width: item.ref.width,
    height: item.ref.height,
  })))
  assert.deepEqual(Object.keys(result).sort(), ['cleanup', 'images', 'provenancePath', 'references'])
  assert.match(result.provenancePath, /native-[a-f0-9-]{36}\.json$/)
  if (process.platform !== 'win32') {
    assert.equal((await lstat(result.provenancePath)).mode & 0o777, 0o600)
    assert.equal((await lstat(join(f.stateDirectory, 'session-source'))).mode & 0o777, 0o700)
    assert.equal((await lstat(join(f.stateDirectory, 'session-source-provenance'))).mode & 0o777, 0o700)
  }
  const importId = basename(result.provenancePath, '.json')
  const provenanceText = await readFile(result.provenancePath, 'utf8')
  assert.ok(!provenanceText.includes(f.root))
  assert.ok(!provenanceText.includes(result.images[0].path))
  assert.ok(!provenanceText.includes(f.stateDirectory))
  assert.deepEqual(await loadNativeImageProvenance({ stateDirectory: f.stateDirectory, importId }), {
    version: 1, importId, sessionId: 'session-fixture', references: result.references,
  })
  await saveNativeImageProvenance({ stateDirectory: f.stateDirectory, taskId: 'agent_task_fixture', sessionId: 'session-fixture', references: result.references })
  assert.deepEqual(await loadNativeImageReference({ stateDirectory: f.stateDirectory, taskId: 'agent_task_fixture', sourceHash: sha256(png.data) }), {
    attachmentId: png.ref.attachmentId,
    sha256: sha256(png.data),
    mediaType: 'image/png',
    bytes: png.ref.bytes,
    width: 16,
    height: 12,
  })
  assert.deepEqual(f.counters, { saveImage: 0, readImage: 0, readImageRequest: 0 })
})

test('wrong attachment id is rejected without resolving files or creating intake output', async (t) => {
  const f = await fixture(t)
  const png = await source(t, f)
  const attachments = attachmentsFor(f.root, [png], f.guard)
  let resolutions = 0
  const imageHostPath = attachments.imageHostPath
  attachments.imageHostPath = async (ref) => { resolutions += 1; return imageHostPath(ref) }
  await assert.rejects(() => importNativeAgentImages({
    images: inputFor({ ref: { attachmentId: 'sha256:' + 'f'.repeat(64) } }), agent: agentFor([png.ref]), attachments, stateDirectory: f.stateDirectory,
  }), { code: 'NOT_FOUND', message: /not found in this session user messages/ })
  assert.equal(resolutions, 0)
  assert.deepEqual(await readdir(f.stateDirectory), [])
  assert.deepEqual(f.counters, { saveImage: 0, readImage: 0, readImageRequest: 0 })
})

test('assistant image and text-only lookalikes cannot supply a cross-session missing ref', async (t) => {
  const f = await fixture(t)
  const png = await source(t, f)
  const assistantOnly = {
    taskId: 'agent_task_other',
    session: { async deriveMessages() { return [{ role: 'assistant', content: [{ type: 'image', attachment: png.ref }] }] } },
  }
  const attachments = attachmentsFor(f.root, [png], f.guard)
  await assert.rejects(() => importNativeAgentImages({ images: inputFor(png), agent: assistantOnly, attachments, stateDirectory: f.stateDirectory }), { code: 'NOT_FOUND' })
  await assert.rejects(() => importNativeAgentImages({ images: inputFor({ ref: { attachmentId: 'sha256:' + sha256(Buffer.from('another-session')) } }), agent: agentFor([png.ref]), attachments, stateDirectory: f.stateDirectory }), { code: 'NOT_FOUND', message: /not found in this session user messages/ })
  assert.deepEqual(await readdir(f.stateDirectory), [])
})

test('tampered source hash fails verification and leaves no private files or provenance', async (t) => {
  const f = await fixture(t)
  const original = await source(t, f)
  const tamperedPath = join(f.root, 'tampered.png')
  const tamperedData = Buffer.from(original.data)
  tamperedData[20] ^= 0xff
  await writeFile(tamperedPath, tamperedData)
  const tampered = { path: tamperedPath, ref: { ...original.ref, bytes: tamperedData.length } }
  const attachments = attachmentsFor(f.root, [tampered], f.guard)
  await assert.rejects(() => importNativeAgentImages({ images: inputFor(original), agent: agentFor([original.ref]), attachments, stateDirectory: f.stateDirectory }), { code: 'CONFLICT', message: /digest does not match/ })
  assert.deepEqual(await readdir(f.stateDirectory), [])
  assert.deepEqual(f.counters, { saveImage: 0, readImage: 0, readImageRequest: 0 })
})

test('verification requires magic, dimensions, size and MIME to agree with the ref', async (t) => {
  const f = await fixture(t)
  const png = await source(t, f)
  const jpeg = await source(t, { ...f, format: 'jpeg', name: 'mismatch' })
  const attachments = attachmentsFor(f.root, [png, jpeg], f.guard)
  const cases = [
    [{ ...png.ref, sha256: sha256(jpeg.data), attachmentId: 'sha256:' + sha256(jpeg.data), mediaType: 'image/png', bytes: jpeg.data.length }, /MIME type/],
    [{ ...png.ref, width: 17 }, /format or dimensions/],
    [{ ...png.ref, height: 0 }, /positive integer/],
    [{ ...png.ref, bytes: 0 }, /positive integer/],
    [{ ...png.ref, bytes: png.ref.bytes - 1 }, /size does not match/],
    [{ ...png.ref, attachmentId: 'sha256:' + sha256(Buffer.from('wrong')).toUpperCase() }, /attachmentId/],
    [{ ...png.ref, mediaType: 'image/bmp' }, /mediaType/],
  ]
  for (const [ref, expected] of cases) {
    await assert.rejects(() => verifyNativeImageReference(ref, attachments), expected)
  }
  const unsupportedPath = join(f.root, 'unsupported.bin')
  const unsupportedData = Buffer.from('not an image')
  await writeFile(unsupportedPath, unsupportedData)
  const unsupported = { path: unsupportedPath, ref: { attachmentId: 'sha256:' + sha256(unsupportedData), sha256: sha256(unsupportedData), mediaType: 'image/png', bytes: unsupportedData.length, width: 1, height: 1 } }
  await assert.rejects(() => verifyNativeImageReference(unsupported.ref, attachmentsFor(f.root, [unsupported], f.guard)), { code: 'UNSUPPORTED', message: /magic bytes/ })
})

test('rejects symlink source and canonical path outside attachment root when supported', async (t) => {
  const f = await fixture(t)
  const png = await source(t, f)
  const attachments = attachmentsFor(f.root, [png], f.guard)
  let linkPath
  try {
    linkPath = join(f.root, 'linked.png')
    await symlink(png.path, linkPath, 'file')
  } catch (error) {
    if (['EPERM', 'EACCES', 'ENOSYS'].includes(error.code)) { t.skip('symlinks are not supported'); return }
    throw error
  }
  const linkStat = await lstat(linkPath)
  let linkResult
  let linkError
  try { linkResult = await verifyNativeImageReference(png.ref, { ...attachments, root: undefined, imageHostPath: async () => linkPath }) } catch (error) { linkError = error }
  if (linkStat.isSymbolicLink()) assert.equal(linkError?.code, 'PATH_REFUSED')
  else assert.equal(linkResult?.path, await import('node:fs/promises').then(({ realpath }) => realpath(linkPath)))

  const outside = await mkdtemp(join(tmpdir(), 'native-attachment-outside-'))
  t.after(() => rm(outside, { recursive: true, force: true }))
  const outsidePath = join(outside, 'outside.png')
  await copyFile(png.path, outsidePath)
  await assert.rejects(() => verifyNativeImageReference(png.ref, { ...attachments, root: f.root, imageHostPath: async () => outsidePath }), { code: 'PATH_REFUSED', message: /outside attachments.root/ })
})

test('rejects non-absolute paths when root is unavailable and verifies canonical paths when root exists', async (t) => {
  const f = await fixture(t)
  const png = await source(t, f)
  const attachments = attachmentsFor(f.root, [png], f.guard)
  await assert.rejects(() => verifyNativeImageReference(png.ref, { ...attachments, root: undefined, imageHostPath: async () => 'relative/source.png' }), { code: 'PATH_REFUSED', message: /absolute/ })
  const verified = await verifyNativeImageReference(png.ref, { ...attachments, root: undefined })
  assert.equal(verified.path, await import('node:fs/promises').then(({ realpath }) => realpath(png.path)))
  assert.deepEqual(verified.data, png.data)
})

test('cleanup removes only the successful import directory and preserves later unrelated output', async (t) => {
  const f = await fixture(t)
  const png = await source(t, f)
  const gif = await source(t, { ...f, format: 'gif', name: 'gif' })
  const attachments = attachmentsFor(f.root, [png, gif], f.guard)
  const first = await importNativeAgentImages({ images: inputFor(png, 'first'), agent: agentFor([png.ref]), attachments, stateDirectory: f.stateDirectory })
  const second = await importNativeAgentImages({ images: inputFor(gif, 'second'), agent: agentFor([gif.ref]), attachments, stateDirectory: f.stateDirectory })
  const keep = join(f.stateDirectory, 'keep.txt')
  await writeFile(keep, 'keep')
  assert.equal((await readdir(join(f.stateDirectory, 'session-source'))).length, 2)
  await first.cleanup()
  await first.cleanup()
  assert.equal((await lstat(first.images[0].path).catch((error) => error.code)), 'ENOENT')
  assert.deepEqual(await readFile(second.images[0].path), gif.data)
  assert.equal(await readFile(keep, 'utf8'), 'keep')
  const firstImportId = basename(first.provenancePath, '.json')
  await assert.rejects(
    loadNativeImageProvenance({ stateDirectory: f.stateDirectory, importId: firstImportId }),
    { code: 'NOT_FOUND' },
  )
  assert.equal((await readdir(join(f.stateDirectory, 'session-source-provenance'))).length, 1)
  t.after(second.cleanup)
})

test('cleanup preserves a staging provenance file that does not match this import', async (t) => {
  const f = await fixture(t)
  const png = await source(t, f)
  const result = await importNativeAgentImages({
    images: inputFor(png, 'source-image'),
    agent: agentFor([png.ref]),
    attachments: attachmentsFor(f.root, [png], f.guard),
    stateDirectory: f.stateDirectory,
  })
  const original = JSON.parse(await readFile(result.provenancePath, 'utf8'))
  await writeFile(result.provenancePath, JSON.stringify({ ...original, sessionId: 'session-other' }))
  await assert.rejects(result.cleanup(), { code: 'CONFLICT', message: /does not match this import/ })
  assert.equal((await readdir(join(f.stateDirectory, 'session-source-provenance'))).includes(basename(result.provenancePath)), true)
})

test('cleanup preserves a replaced private staging directory and reports the identity conflict', async (t) => {
  const f = await fixture(t)
  const png = await source(t, f)
  const result = await importNativeAgentImages({
    images: inputFor(png, 'source-image'),
    agent: agentFor([png.ref]),
    attachments: attachmentsFor(f.root, [png], f.guard),
    stateDirectory: f.stateDirectory,
  })
  const sourceDirectory = dirname(result.images[0].path)
  await rename(sourceDirectory, sourceDirectory + '-original')
  await mkdir(sourceDirectory)
  await writeFile(join(sourceDirectory, 'replacement.txt'), 'not ours')
  await assert.rejects(result.cleanup(), (error) => error?.code === 'CONFLICT' && /changed during cleanup/.test(error.message))
  assert.equal(await readFile(join(sourceDirectory, 'replacement.txt'), 'utf8'), 'not ours')
})

test('cleanup deterministically recovers a quarantined staging directory and reports a mismatched leftover', async (t) => {
  const f = await fixture(t)
  const png = await source(t, f)
  const first = await importNativeAgentImages({
    images: inputFor(png, 'first'),
    agent: agentFor([png.ref]),
    attachments: attachmentsFor(f.root, [png], f.guard),
    stateDirectory: f.stateDirectory,
  })
  const firstDirectory = dirname(first.images[0].path)
  const firstQuarantine = join(dirname(firstDirectory), '.native-cleanup-' + sha256(resolve(firstDirectory)).slice(0, 32))
  await rename(firstDirectory, firstQuarantine)
  await first.cleanup()
  assert.equal((await lstat(firstQuarantine).catch((error) => error.code)), 'ENOENT')
  assert.equal((await readdir(join(f.stateDirectory, 'session-source'))).length, 0)

  const second = await importNativeAgentImages({
    images: inputFor(png, 'second'),
    agent: agentFor([png.ref]),
    attachments: attachmentsFor(f.root, [png], f.guard),
    stateDirectory: f.stateDirectory,
  })
  const secondDirectory = dirname(second.images[0].path)
  const secondQuarantine = join(dirname(secondDirectory), '.native-cleanup-' + sha256(resolve(secondDirectory)).slice(0, 32))
  await rename(secondDirectory, secondDirectory + '-backup')
  await mkdir(secondQuarantine)
  await writeFile(join(secondQuarantine, 'not-ours.txt'), 'replacement')
  await assert.rejects(
    second.cleanup(),
    (error) => error?.code === 'CONFLICT' && error.quarantinePath === secondQuarantine && String(error.message).includes(secondQuarantine),
  )
  assert.equal(await readFile(join(secondQuarantine, 'not-ours.txt'), 'utf8'), 'replacement')
})

test('cleanup removes deterministic quarantined staging provenance after the original path was renamed', async (t) => {
  const f = await fixture(t)
  const png = await source(t, f)
  const result = await importNativeAgentImages({
    images: inputFor(png, 'source-image'),
    agent: agentFor([png.ref]),
    attachments: attachmentsFor(f.root, [png], f.guard),
    stateDirectory: f.stateDirectory,
  })
  const original = result.provenancePath
  const quarantine = join(dirname(original), '.native-cleanup-' + sha256(resolve(original)).slice(0, 32))
  await rename(original, quarantine)
  await result.cleanup()
  assert.equal(await lstat(quarantine).catch((error) => error.code), 'ENOENT')
  assert.equal(await lstat(original).catch((error) => error.code), 'ENOENT')
  assert.deepEqual(await readdir(join(f.stateDirectory, 'session-source-provenance')), [])
  assert.deepEqual(await readdir(join(f.stateDirectory, 'session-source')), [])
})

test('cleanup preserves mismatched quarantined staging provenance instead of deleting unknown files', async (t) => {
  const f = await fixture(t)
  const png = await source(t, f)
  const result = await importNativeAgentImages({
    images: inputFor(png, 'source-image'),
    agent: agentFor([png.ref]),
    attachments: attachmentsFor(f.root, [png], f.guard),
    stateDirectory: f.stateDirectory,
  })
  const original = result.provenancePath
  const quarantine = join(dirname(original), '.native-cleanup-' + sha256(resolve(original)).slice(0, 32))
  await rename(original, quarantine)
  const tampered = JSON.parse(await readFile(quarantine, 'utf8'))
  await writeFile(quarantine, JSON.stringify({ ...tampered, sessionId: 'session-other' }))
  await assert.rejects(
    result.cleanup(),
    (error) => error?.code === 'CONFLICT' && error.quarantinePath === quarantine
      && String(error.message).includes(quarantine) && /does not match this import/.test(error.message),
  )
  assert.equal((await lstat(quarantine)).isFile(), true)
  assert.equal(JSON.parse(await readFile(quarantine, 'utf8')).sessionId, 'session-other')

  const unknownImport = await importNativeAgentImages({
    images: inputFor(png, 'unknown-image'),
    agent: agentFor([png.ref]),
    attachments: attachmentsFor(f.root, [png], f.guard),
    stateDirectory: f.stateDirectory,
  })
  const unknownOriginal = unknownImport.provenancePath
  const unknownQuarantine = join(dirname(unknownOriginal), '.native-cleanup-' + sha256(resolve(unknownOriginal)).slice(0, 32))
  await rename(unknownOriginal, unknownQuarantine)
  await rm(unknownQuarantine)
  await writeFile(unknownQuarantine, 'not our staging proof')
  await assert.rejects(
    unknownImport.cleanup(),
    (error) => error?.code === 'CONFLICT' && error.quarantinePath === unknownQuarantine
      && String(error.message).includes(unknownQuarantine),
  )
  assert.equal(await readFile(unknownQuarantine, 'utf8'), 'not our staging proof')
  await rm(quarantine, { force: true })
  await rm(unknownQuarantine, { force: true })
})

test('cleanup continues checking the original staging proof after removing a matching quarantine leftover', async (t) => {
  const f = await fixture(t)
  const png = await source(t, f)
  const result = await importNativeAgentImages({
    images: inputFor(png, 'source-image'),
    agent: agentFor([png.ref]),
    attachments: attachmentsFor(f.root, [png], f.guard),
    stateDirectory: f.stateDirectory,
  })
  const original = result.provenancePath
  const quarantine = join(dirname(original), '.native-cleanup-' + sha256(resolve(original)).slice(0, 32))
  await rename(original, quarantine)
  await writeFile(original, 'replacement provenance')
  await assert.rejects(
    result.cleanup(),
    (error) => error?.code === 'CONFLICT' && /changed during cleanup/.test(error.message),
  )
  assert.equal(await lstat(quarantine).catch((error) => error.code), 'ENOENT')
  assert.equal(await readFile(original, 'utf8'), 'replacement provenance')
})

test('cleanup continues checking the original source directory after removing a matching quarantine leftover', async (t) => {
  const f = await fixture(t)
  const png = await source(t, f)
  const result = await importNativeAgentImages({
    images: inputFor(png, 'source-image'),
    agent: agentFor([png.ref]),
    attachments: attachmentsFor(f.root, [png], f.guard),
    stateDirectory: f.stateDirectory,
  })
  const sourceDirectory = dirname(result.images[0].path)
  const quarantine = join(dirname(sourceDirectory), '.native-cleanup-' + sha256(resolve(sourceDirectory)).slice(0, 32))
  await rename(sourceDirectory, quarantine)
  await mkdir(sourceDirectory)
  await writeFile(join(sourceDirectory, 'replacement.txt'), 'not ours')
  await assert.rejects(
    result.cleanup(),
    (error) => error?.code === 'CONFLICT' && /changed during cleanup/.test(error.message),
  )
  assert.equal(await lstat(quarantine).catch((error) => error.code), 'ENOENT')
  assert.equal(await readFile(join(sourceDirectory, 'replacement.txt'), 'utf8'), 'not ours')
})

test('next import reports preserved native cleanup leftovers without deleting them', async (t) => {
  const f = await fixture(t)
  const png = await source(t, f)
  const first = await importNativeAgentImages({
    images: inputFor(png, 'first'),
    agent: agentFor([png.ref]),
    attachments: attachmentsFor(f.root, [png], f.guard),
    stateDirectory: f.stateDirectory,
  })
  const firstDirectory = dirname(first.images[0].path)
  const firstDirectoryQuarantine = join(dirname(firstDirectory), '.native-cleanup-' + sha256(resolve(firstDirectory)).slice(0, 32))
  const firstProofQuarantine = join(dirname(first.provenancePath), '.native-cleanup-' + sha256(resolve(first.provenancePath)).slice(0, 32))
  await rename(firstDirectory, firstDirectoryQuarantine)
  await rename(first.provenancePath, firstProofQuarantine)

  const second = await importNativeAgentImages({
    images: inputFor(png, 'second'),
    agent: agentFor([png.ref]),
    attachments: attachmentsFor(f.root, [png], f.guard),
    stateDirectory: f.stateDirectory,
  })
  assert.equal(Array.isArray(second.diagnostics), true)
  const reported = second.diagnostics.filter((item) => item.code === 'CLEANUP_LEFTOVER_PRESERVED')
  assert.deepEqual(
    reported.map((item) => item.path).sort(),
    [firstDirectoryQuarantine, firstProofQuarantine].sort(),
  )
  assert.deepEqual(reported.map((item) => item.entryType).sort(), ['directory', 'file'])
  assert.equal((await lstat(firstDirectoryQuarantine)).isDirectory(), true)
  assert.equal((await lstat(firstProofQuarantine)).isFile(), true)
  await second.cleanup()
  assert.equal((await lstat(firstDirectoryQuarantine)).isDirectory(), true)
  assert.equal((await lstat(firstProofQuarantine)).isFile(), true)
})

test('enforces 12-image and 32 MiB aggregate limits before image resolution', async (t) => {
  const f = await fixture(t)
  const png = await source(t, f)
  const attachments = attachmentsFor(f.root, [png], f.guard)
  let resolutions = 0
  attachments.imageHostPath = async () => { resolutions += 1; return png.path }
  const many = Array.from({ length: 13 }, (_, index) => ({ id: 'image-' + index, attachmentId: png.ref.attachmentId }))
  await assert.rejects(() => importNativeAgentImages({ images: many, agent: agentFor([png.ref]), attachments, stateDirectory: f.stateDirectory }), { code: 'LIMIT_EXCEEDED', message: /At most 12/ })

  const largeRef = { ...png.ref, bytes: 9 * 1024 * 1024 }
  await assert.rejects(() => importNativeAgentImages({ images: inputFor(png), agent: agentFor([largeRef]), attachments, stateDirectory: f.stateDirectory }), { code: 'LIMIT_EXCEEDED', message: /8 MiB/ })
  assert.equal(resolutions, 0)

  const refs = Array.from({ length: 5 }, (_, index) => {
    const hash = String(index + 1).padStart(64, '0')
    return { ...png.ref, sha256: hash, attachmentId: 'sha256:' + hash, bytes: 7 * 1024 * 1024 }
  })
  const inputs = refs.map((ref, index) => ({ id: 'image-' + index, attachmentId: ref.attachmentId }))
  await assert.rejects(() => importNativeAgentImages({ images: inputs, agent: agentFor(refs), attachments, stateDirectory: f.stateDirectory }), { code: 'LIMIT_EXCEEDED', message: /32 MiB/ })
  assert.equal(resolutions, 0)
  assert.deepEqual(await readdir(f.stateDirectory), [])
})

test('abort cleans the private directory and does not publish provenance', async (t) => {
  const f = await fixture(t)
  const png = await source(t, f)
  const gif = await source(t, { ...f, format: 'gif', name: 'gif' })
  const controller = new AbortController()
  const sources = [png, gif]
  const attachments = attachmentsFor(f.root, sources, f.guard)
  const imageHostPath = attachments.imageHostPath
  let resolutions = 0
  attachments.imageHostPath = async (ref) => {
    resolutions += 1
    if (resolutions === 2) controller.abort()
    return imageHostPath(ref)
  }
  await assert.rejects(() => importNativeAgentImages({
    images: sources.map((item, index) => ({ id: 'image-' + index, attachmentId: item.ref.attachmentId })),
    agent: agentFor(sources.map((item) => item.ref)), attachments, stateDirectory: f.stateDirectory, signal: controller.signal,
  }), { name: 'AbortError' })
  assert.deepEqual(await readdir(f.stateDirectory), [])
})

test('provenance loader rejects malformed, tampered, cross-task and path-shaped entries', async (t) => {
  const f = await fixture(t)
  const png = await source(t, f)
  const result = await importNativeAgentImages({ images: inputFor(png), agent: agentFor([png.ref]), attachments: attachmentsFor(f.root, [png], f.guard), stateDirectory: f.stateDirectory })
  t.after(result.cleanup)
  const importId = basename(result.provenancePath, '.json')
  const originalText = await readFile(result.provenancePath, 'utf8')
  const valid = JSON.parse(originalText)
  const invalid = [
    { ...valid, references: [{ ...valid.references[0], attachmentId: 'sha256:' + sha256(Buffer.from('wrong')) }] },
    { ...valid, references: [{ ...valid.references[0], sourceHash: sha256(Buffer.from('wrong')) }] },
    { ...valid, references: [{ ...valid.references[0], id: '../escape' }] },
    { ...valid, references: [{ ...valid.references[0], id: 'task-source', path: result.images[0].path }] },
    { ...valid, references: [{ ...valid.references[0], bytes: 0 }] },
    { ...valid, version: 2 },
  ]
  for (const [index, value] of invalid.entries()) {
    assert.throws(() => validateNativeImageProvenance(value), 'invalid provenance case ' + index)
    await writeFile(result.provenancePath, JSON.stringify(value))
    await assert.rejects(() => loadNativeImageProvenance({ stateDirectory: f.stateDirectory, importId }), 'invalid provenance load case ' + index)
  }
  await writeFile(result.provenancePath, '{broken')
  await assert.rejects(() => loadNativeImageProvenance({ stateDirectory: f.stateDirectory, importId }), SyntaxError)
  await writeFile(result.provenancePath, originalText)
  await assert.rejects(() => loadNativeImageReference({ stateDirectory: f.stateDirectory, taskId: '../escape', sourceHash: sha256(png.data) }), { code: 'INVALID_INPUT' })
  await assert.rejects(() => loadNativeImageReference({ stateDirectory: f.stateDirectory, taskId: 'agent_task_other', sourceHash: sha256(png.data) }), { code: 'NOT_FOUND' })
  await assert.rejects(() => loadNativeImageReference({ stateDirectory: f.stateDirectory, taskId: 'agent_task_fixture', sourceHash: 'F'.repeat(64) }), { code: 'INVALID_INPUT' })
})

test('saveNativeImageProvenance atomically writes task-prefixed validated references loadable by task and hash', async (t) => {
  const f = await fixture(t)
  const png = await source(t, f)
  const references = [{ id: 'task-source', attachmentId: png.ref.attachmentId, sourceHash: sha256(png.data), mediaType: 'image/png', bytes: png.data.length, width: 16, height: 12 }]
  const taskId = 'agent_task_' + 'a'.repeat(128)
  const path = await saveNativeImageProvenance({ stateDirectory: f.stateDirectory, taskId, sessionId: 'session-other', references })
  assert.match(path, /session-source-provenance[/\\]agent_task_[a-f0-9]{128}-[a-f0-9-]{36}\.json$/)
  if (process.platform !== 'win32') assert.equal((await lstat(path)).mode & 0o777, 0o600)
  assert.deepEqual(await readdir(join(f.stateDirectory, 'session-source-provenance')), [basename(path)])
  const importId = basename(path, '.json')
  assert.deepEqual(await loadNativeImageProvenance({ stateDirectory: f.stateDirectory, importId }), { version: 1, importId, sessionId: 'session-other', references })
  assert.deepEqual(await loadNativeImageReference({ stateDirectory: f.stateDirectory, taskId, sourceHash: sha256(png.data) }), {
    attachmentId: png.ref.attachmentId,
    sha256: sha256(png.data),
    mediaType: 'image/png',
    bytes: png.data.length,
    width: 16,
    height: 12,
  })
  await assert.rejects(() => saveNativeImageProvenance({ stateDirectory: f.stateDirectory, taskId: '../escape', sessionId: 'session', references }), { code: 'INVALID_INPUT' })
  await assert.rejects(() => saveNativeImageProvenance({ stateDirectory: f.stateDirectory, taskId, sessionId: 'session', references: [{ ...references[0], id: '../escape' }] }), { code: 'INVALID_INPUT' })
  assert.equal((await readdir(join(f.stateDirectory, 'session-source-provenance'))).length, 1)
})

test('each import gets an isolated staging identity across sessions and preserves peer copies on cleanup', async (t) => {
  const f = await fixture(t)
  const png = await source(t, f)
  const attachments = attachmentsFor(f.root, [png], f.guard)
  const first = await importNativeAgentImages({
    images: inputFor(png, 'source-image'),
    agent: agentFor([png.ref], 'agent_task_fixture', 'session-a'),
    attachments,
    stateDirectory: f.stateDirectory,
  })
  const second = await importNativeAgentImages({
    images: inputFor(png, 'source-image'),
    agent: agentFor([png.ref], 'agent_task_fixture', 'session-b'),
    attachments,
    stateDirectory: f.stateDirectory,
  })
  t.after(second.cleanup)
  assert.match(first.provenancePath, /session-source-provenance[/\\]native-[a-f0-9-]{36}\.json$/)
  assert.match(second.provenancePath, /session-source-provenance[/\\]native-[a-f0-9-]{36}\.json$/)
  assert.notEqual(first.provenancePath, second.provenancePath)
  assert.notEqual(dirname(first.images[0].path), dirname(second.images[0].path))
  assert.equal(basename(dirname(first.images[0].path)), basename(first.provenancePath, '.json').slice('native-'.length))
  assert.equal(basename(dirname(second.images[0].path)), basename(second.provenancePath, '.json').slice('native-'.length))
  const firstId = basename(first.provenancePath, '.json')
  const secondId = basename(second.provenancePath, '.json')
  assert.equal((await loadNativeImageProvenance({ stateDirectory: f.stateDirectory, importId: firstId })).sessionId, 'session-a')
  assert.equal((await loadNativeImageProvenance({ stateDirectory: f.stateDirectory, importId: secondId })).sessionId, 'session-b')
  assert.equal((await readdir(join(f.stateDirectory, 'session-source-provenance'))).length, 2)

  await first.cleanup()
  assert.equal((await lstat(first.images[0].path).catch((error) => error.code)), 'ENOENT')
  assert.deepEqual(await readFile(second.images[0].path), png.data)
  assert.equal((await readdir(join(f.stateDirectory, 'session-source'))).length, 1)
  const provenanceFiles = await readdir(join(f.stateDirectory, 'session-source-provenance'))
  assert.equal(provenanceFiles.includes(basename(first.provenancePath)), false)
  assert.equal(provenanceFiles.includes(basename(second.provenancePath)), true)
})

test('concurrent same-image imports in different sessions do not collide', async (t) => {
  const f = await fixture(t)
  const png = await source(t, f)
  const attachments = attachmentsFor(f.root, [png], f.guard)
  const [first, second] = await Promise.all([
    importNativeAgentImages({
      images: inputFor(png, 'source-image'),
      agent: agentFor([png.ref], 'agent_task_fixture', 'session-a'),
      attachments,
      stateDirectory: f.stateDirectory,
    }),
    importNativeAgentImages({
      images: inputFor(png, 'source-image'),
      agent: agentFor([png.ref], 'agent_task_fixture', 'session-b'),
      attachments,
      stateDirectory: f.stateDirectory,
    }),
  ])
  t.after(first.cleanup)
  t.after(second.cleanup)
  assert.notEqual(first.provenancePath, second.provenancePath)
  assert.notEqual(first.images[0].path, second.images[0].path)
  assert.deepEqual(await readFile(first.images[0].path), png.data)
  assert.deepEqual(await readFile(second.images[0].path), png.data)
  const provenances = await Promise.all([
    loadNativeImageProvenance({ stateDirectory: f.stateDirectory, importId: basename(first.provenancePath, '.json') }),
    loadNativeImageProvenance({ stateDirectory: f.stateDirectory, importId: basename(second.provenancePath, '.json') }),
  ])
  assert.deepEqual(provenances.map((provenance) => provenance.sessionId).sort(), ['session-a', 'session-b'])
})

test('legacy cross-session and corrupt native staging proofs no longer block new imports', async (t) => {
  const f = await fixture(t)
  const png = await source(t, f)
  const provenanceDirectory = join(f.stateDirectory, 'session-source-provenance')
  await mkdir(provenanceDirectory, { recursive: true })
  const legacyProof = {
    version: 1,
    importId: 'native-legacy',
    sessionId: 'session-legacy',
    references: [{
      id: 'source-image',
      attachmentId: png.ref.attachmentId,
      sourceHash: sha256(png.data),
      mediaType: 'image/png',
      bytes: png.data.length,
      width: 16,
      height: 12,
    }],
  }
  await writeFile(join(provenanceDirectory, 'native-legacy.json'), JSON.stringify(legacyProof))
  await writeFile(join(provenanceDirectory, 'native-corrupt.json'), '{broken')
  const result = await importNativeAgentImages({
    images: inputFor(png, 'source-image'),
    agent: agentFor([png.ref]),
    attachments: attachmentsFor(f.root, [png], f.guard),
    stateDirectory: f.stateDirectory,
  })
  t.after(result.cleanup)
  const importId = basename(result.provenancePath, '.json')
  assert.notEqual(importId, 'native-legacy')
  assert.deepEqual(await loadNativeImageProvenance({ stateDirectory: f.stateDirectory, importId }), {
    version: 1,
    importId,
    sessionId: 'session-fixture',
    references: result.references,
  })
  assert.equal((await readdir(provenanceDirectory)).includes('native-legacy.json'), true)
  assert.equal((await readdir(provenanceDirectory)).includes('native-corrupt.json'), true)
})

test('zero saveImage, readImage and readImageRequest calls across all success and failure cases', async (t) => {
  const f = await fixture(t)
  const png = await source(t, f)
  const attachments = attachmentsFor(f.root, [png], f.guard)
  const result = await importNativeAgentImages({ images: inputFor(png), agent: agentFor([png.ref]), attachments, stateDirectory: f.stateDirectory })
  await result.cleanup()
  await assert.rejects(() => importNativeAgentImages({ images: inputFor(png), agent: agentFor([{ ...png.ref, width: 99 }]), attachments, stateDirectory: f.stateDirectory }), { code: 'CONFLICT' })
  await assert.rejects(() => importNativeAgentImages({ images: inputFor(png), agent: agentFor([]), attachments, stateDirectory: f.stateDirectory }), { code: 'NOT_FOUND' })
  assert.deepEqual(f.counters, { saveImage: 0, readImage: 0, readImageRequest: 0 })
})
