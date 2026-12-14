import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import {
  assertJsonObject,
  assertJsonSafe,
  IMAGE_RUNTIME_MAX_MESSAGE_BYTES,
  IMAGE_RUNTIME_PROTOCOL_VERSION,
  IMAGE_RUNTIME_SHARP_VERSION,
  type ImageRuntimeErrorCode,
  type ImageRuntimeErrorBody,
  type ImageRuntimeReady,
  type ImageRuntimeRequest,
  type ImageRuntimeRequestOptions,
  type ImageRuntimeResponse,
  type JsonObject,
  type JsonValue,
} from './protocol.ts'
import { defaultImageRuntimeRoot, installImageRuntime } from './runtime-installer.ts'

export interface ImageRuntimeClientOptions {
  dataRoot?: string
  runtimeRoot?: string
  requestTimeoutMs?: number
  startupTimeoutMs?: number
  idleTimeoutMs?: number
  maxRespawns?: number
  maxPendingRequests?: number
  autoInstall?: boolean
  packageManager?: 'auto' | 'npm' | 'pnpm'
  installTimeoutMs?: number
  electronPath?: string
  signal?: AbortSignal
}

export class ImageRuntimeError extends Error {
  readonly code: ImageRuntimeErrorCode
  readonly retryable: boolean
  readonly requestId?: string

  constructor(code: ImageRuntimeErrorCode, message: string, options: { retryable?: boolean; requestId?: string; cause?: unknown } = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause })
    this.name = 'ImageRuntimeError'
    this.code = code
    this.retryable = options.retryable ?? false
    if (options.requestId) this.requestId = options.requestId
  }
}

interface PendingRequest {
  request: ImageRuntimeRequest
  state: ChildProcess
  resolve: (value: JsonValue) => void
  reject: (error: unknown) => void
  timer?: NodeJS.Timeout
  abort?: AbortSignal
  onAbort?: () => void
}

interface ChildProcess {
  child: ChildProcessWithoutNullStreams
  ready: Promise<ImageRuntimeReady>
  startupTimer?: NodeJS.Timeout
  stopping: boolean
  buffer: string
}

interface ImageRuntimeClientDependencies {
  spawnChild?: typeof spawn
  installRuntime?: typeof installImageRuntime
}

const MODULE_DIRECTORY = dirname(fileURLToPath(import.meta.url))
const require = createRequire(import.meta.url)
const MUTATING_METHODS = new Set([
  'removeAlphaAndWrite',
  'renderAsset',
  'createSceneCanvas',
  'gradeSceneBackground',
  'compositeProductLayer',
  'buildFidelityContactSheet',
  'composeDetailPage',
  'postProcessComfyOutput',
])

function parseIdleTimeout(value: string | undefined): number {
  if (value === undefined || value.trim() === '') return 60_000
  const parsed = Number(value)
  if (!Number.isSafeInteger(parsed) || parsed < 0) throw new Error('DSH_XXJ_IMAGE_RUNTIME_IDLE_TIMEOUT_MS must be a nonnegative integer')
  return parsed
}

function runtimeRootFromOptions(options: ImageRuntimeClientOptions): string {
  return resolve(options.runtimeRoot ?? (options.dataRoot ? join(options.dataRoot, 'image-runtime') : defaultImageRuntimeRoot()))
}

/** Compiled dist/image-runtime/child.js wins; tsx runs src/image-runtime/child.ts in tests. */
export function resolveImageRuntimeChildEntry(moduleDirectory = MODULE_DIRECTORY): { entry: string; args: string[] } {
  const compiled = join(moduleDirectory, 'child.js')
  if (existsSync(compiled)) return { entry: compiled, args: [] }
  const source = join(moduleDirectory, 'child.ts')
  const tsx = require.resolve('tsx')
  return { entry: source, args: ['--import', pathToFileURL(tsx).href] }
}

export class ImageRuntimeClient {
  readonly runtimeRoot: string
  private readonly options: Required<Omit<ImageRuntimeClientOptions, 'dataRoot' | 'runtimeRoot' | 'electronPath' | 'signal'>> & Pick<ImageRuntimeClientOptions, 'electronPath' | 'signal'>
  private process?: ChildProcess
  private readonly pending = new Map<string, PendingRequest>()
  private sequence = 0
  private queued = 0
  private queue: Promise<unknown> = Promise.resolve()
  private startup: Promise<ImageRuntimeReady> | undefined
  private idleTimer?: NodeJS.Timeout
  private respawns = 0
  private disposed = false
  private readyVersion?: string
  private startupController: AbortController | undefined
  private disposePromise?: Promise<void>
  private readonly spawnChild: typeof spawn
  private readonly installRuntime: typeof installImageRuntime

  constructor(options: ImageRuntimeClientOptions = {}, dependencies: ImageRuntimeClientDependencies = {}) {
    this.runtimeRoot = runtimeRootFromOptions(options)
    this.spawnChild = dependencies.spawnChild ?? spawn
    this.installRuntime = dependencies.installRuntime ?? installImageRuntime
    this.options = {
      requestTimeoutMs: options.requestTimeoutMs ?? 60_000,
      startupTimeoutMs: options.startupTimeoutMs ?? 30_000,
      idleTimeoutMs: options.idleTimeoutMs ?? parseIdleTimeout(process.env['DSH_XXJ_IMAGE_RUNTIME_IDLE_TIMEOUT_MS']),
      maxRespawns: options.maxRespawns ?? 2,
      maxPendingRequests: options.maxPendingRequests ?? 128,
      autoInstall: options.autoInstall ?? true,
      packageManager: options.packageManager ?? 'auto',
      installTimeoutMs: options.installTimeoutMs ?? 180_000,
      ...(options.electronPath ? { electronPath: options.electronPath } : {}),
      ...(options.signal ? { signal: options.signal } : {}),
    }
  }

  getDiagnostics(): { childPid?: number; sharpVersion?: string; runtimeRoot: string; queueLength: number; pending: number; leases: number } {
    return {
      ...(this.process?.child.pid !== undefined ? { childPid: this.process.child.pid } : {}),
      ...(this.readyVersion ? { sharpVersion: this.readyVersion } : {}),
      runtimeRoot: this.runtimeRoot,
      queueLength: this.queued,
      pending: this.pending.size,
      leases: 0,
    }
  }

  /** Requests are serialized, including startup and lazy installation. */
  request<T = JsonValue>(method: string, params: JsonObject = {}, options: ImageRuntimeRequestOptions = {}): Promise<T> {
    if (this.disposed) return Promise.reject(new ImageRuntimeError('disposed', 'Image runtime client has been disposed'))
    if (!method) return Promise.reject(new ImageRuntimeError('invalid_params', 'method must be non-empty'))
    if (options.signal?.aborted || this.options.signal?.aborted) return Promise.reject(new ImageRuntimeError('aborted', 'Image runtime request was aborted'))
    const timeoutMs = options.timeoutMs ?? this.options.requestTimeoutMs
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return Promise.reject(new ImageRuntimeError('invalid_params', 'timeoutMs must be positive'))
    const startedAt = Date.now()
    if (this.queued >= this.options.maxPendingRequests) {
      return Promise.reject(new ImageRuntimeError('runtime_unavailable', 'Image runtime request queue is full', { retryable: true }))
    }
    try {
      assertJsonObject(params, 'params')
      assertJsonSafe(params, 'params')
      if (Buffer.byteLength(JSON.stringify({ protocolVersion: IMAGE_RUNTIME_PROTOCOL_VERSION, requestId: 'size-check', method, params }), 'utf8') > IMAGE_RUNTIME_MAX_MESSAGE_BYTES) {
        throw new TypeError('Image runtime request exceeds the 64 MiB message limit')
      }
    } catch (error) {
      return Promise.reject(new ImageRuntimeError('invalid_params', error instanceof Error ? error.message : String(error)))
    }
    this.queued += 1
    const operation = this.queue.then(() => this.execute<T>(method, params, options, startedAt))
    this.queue = operation.finally(() => { this.queued = Math.max(0, this.queued - 1) }).catch(() => undefined)
    return operation
  }

  private async execute<T>(method: string, params: JsonObject, options: ImageRuntimeRequestOptions, startedAt: number): Promise<T> {
    const timeoutMs = options.timeoutMs ?? this.options.requestTimeoutMs
    if (Date.now() - startedAt >= timeoutMs) throw new ImageRuntimeError('timeout', 'Image runtime request timed out', { retryable: false })
    if (options.signal?.aborted || this.options.signal?.aborted) throw new ImageRuntimeError('aborted', 'Image runtime request was aborted')
    const controller = new AbortController()
    const abort = (): void => controller.abort(options.signal?.reason)
    if (options.signal?.aborted) abort()
    else options.signal?.addEventListener('abort', abort, { once: true })
    let timedOut = false
    const deadlineAt = startedAt + timeoutMs
    const deadline = setTimeout(() => {
      timedOut = true
      controller.abort(new ImageRuntimeError('timeout', 'Image runtime request timed out after ' + timeoutMs + 'ms', { retryable: true }))
    }, timeoutMs)
    deadline.unref()
    const signal = controller.signal
    const id = 'ir_' + (++this.sequence).toString(36) + '_' + Math.random().toString(36).slice(2, 10)
    let attempt = 0
    try {
      while (true) {
      if (signal.aborted) throw this.abortError(signal, timedOut)
      const child = await this.ensureChild(signal, timeoutMs)
      if (signal.aborted) throw this.abortError(signal, timedOut)
      if (child.stopping) throw new ImageRuntimeError('runtime_unavailable', 'Image runtime child is stopping', { retryable: true })
      try {
        const result = await new Promise<T>((resolvePromise, reject) => {
          const pending: PendingRequest = {
            request: { protocolVersion: IMAGE_RUNTIME_PROTOCOL_VERSION, requestId: id, method, params },
            state: child,
            resolve: (value) => resolvePromise(value as T),
            reject,
          }
          pending.timer = setTimeout(() => {
            if (!this.pending.has(id)) return
            this.clearPending(pending)
            reject(new ImageRuntimeError('timeout', 'Image runtime request timed out after ' + timeoutMs + 'ms', { retryable: false, requestId: id }))
            // A timed-out native operation may still be running; never reuse it.
            void this.killChild('SIGKILL', child)
          }, Math.max(1, deadlineAt - Date.now()))
          if (signal) {
            pending.abort = signal
            pending.onAbort = () => {
              if (!this.pending.has(id)) return
              this.clearPending(pending)
              reject(this.abortError(signal, timedOut, id))
              // The child cannot be interrupted safely mid-native-call, so hard
              // terminate it and let the next serialized request respawn.
              void this.killChild('SIGKILL', child)
            }
            signal.addEventListener('abort', pending.onAbort, { once: true })
            if (signal.aborted) pending.onAbort()
          }
          this.pending.set(id, pending)
          try {
            child.child.stdin.write(JSON.stringify(pending.request) + '\n')
          } catch (error) {
            this.clearPending(pending)
            reject(error)
          }
        })
        this.touchIdle()
        return result
      } catch (error) {
        if (error instanceof ImageRuntimeError && error.code !== 'runtime_unavailable') throw error
        // A failed child may have completed a write. Never replay mutating operations.
        if (MUTATING_METHODS.has(method)) throw error
        attempt += 1
        if (attempt > this.options.maxRespawns || this.disposed) {
          throw new ImageRuntimeError('runtime_unavailable', 'Image runtime failed: ' + (error instanceof Error ? error.message : String(error)), { retryable: true, cause: error })
        }
        // Only unexpected child failures reach here; operation errors are non-retryable.
        this.respawns += 1
        await this.stopChild()
      }
      }
    } finally {
      clearTimeout(deadline)
      options.signal?.removeEventListener('abort', abort)
    }
  }

  private abortError(signal: AbortSignal, timedOut: boolean, requestId?: string): ImageRuntimeError {
    if (timedOut || signal.reason instanceof ImageRuntimeError && signal.reason.code === 'timeout') {
      return new ImageRuntimeError('timeout', 'Image runtime request timed out', { retryable: false, ...(requestId ? { requestId } : {}) })
    }
    return new ImageRuntimeError('aborted', 'Image runtime request was aborted', { ...(requestId ? { requestId } : {}) })
  }

  private async ensureChild(signal?: AbortSignal, timeoutMs = this.options.startupTimeoutMs): Promise<ChildProcess> {
    if (this.disposed) throw new ImageRuntimeError('disposed', 'Image runtime client has been disposed')
    if (this.process && !this.process.stopping) return this.process
    if (!this.startup) {
      const controller = new AbortController()
      const startupSignal = signal ? AbortSignal.any([controller.signal, signal]) : controller.signal
      this.startupController = controller
      const startup = this.startChild(startupSignal, timeoutMs).finally(() => {
        if (this.startup === startup) {
          this.startup = undefined
          this.startupController = undefined
        }
      })
      this.startup = startup
    }
    await Promise.race([
      this.startup,
      new Promise<never>((_resolvePromise, rejectPromise) => {
        if (!signal) return
        const onAbort = (): void => {
          signal.removeEventListener('abort', onAbort)
          rejectPromise(signal.reason instanceof ImageRuntimeError ? signal.reason : new ImageRuntimeError('aborted', 'Image runtime startup was aborted'))
          void this.killChild('SIGKILL')
        }
        if (signal.aborted) onAbort()
        else signal.addEventListener('abort', onAbort, { once: true })
      }),
    ])
    if (!this.process || this.process.stopping) throw new ImageRuntimeError('runtime_unavailable', 'Image runtime child is unavailable', { retryable: true })
    return this.process
  }

  private async startChild(signal?: AbortSignal, timeoutMs = this.options.startupTimeoutMs): Promise<ImageRuntimeReady> {
    if (this.options.autoInstall) {
      await this.installRuntime({
        runtimeRoot: this.runtimeRoot,
        packageManager: this.options.packageManager,
        installTimeoutMs: this.options.installTimeoutMs,
        ...(signal ?? this.options.signal ? { signal: signal ?? this.options.signal } : {}),
      })
    }
    if (this.disposed) throw new ImageRuntimeError('disposed', 'Image runtime client has been disposed')
    if (signal?.aborted) throw signal.reason instanceof Error ? signal.reason : new ImageRuntimeError('aborted', 'Image runtime startup was aborted')
    const { entry, args } = resolveImageRuntimeChildEntry()
    const child = this.spawnChild(this.options.electronPath ?? process.execPath, [...args, entry], {
      env: {
        ...process.env,
        ELECTRON_RUN_AS_NODE: '1',
        DSH_XXJ_IMAGE_RUNTIME_ROOT: this.runtimeRoot,
      },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    })
    let stderr = ''
    child.stderr.on('data', (chunk: Buffer) => { stderr = (stderr + chunk.toString('utf8')).slice(-16_000) })
    const state: ChildProcess = { child, ready: Promise.resolve({} as ImageRuntimeReady), stopping: false, buffer: '' }
    state.ready = new Promise<ImageRuntimeReady>((resolveReady, rejectReady) => {
      state.startupTimer = setTimeout(() => {
        rejectReady(new ImageRuntimeError('startup_failed', 'Image runtime startup timed out: ' + stderr.trim(), { retryable: true }))
        void this.killChild('SIGKILL', state)
      }, Math.min(this.options.startupTimeoutMs, Math.max(1, timeoutMs)))
      state.startupTimer.unref()
      const abortStartup = (): void => { child.kill('SIGKILL') }
      const clearStartupAbort = (): void => signal?.removeEventListener('abort', abortStartup)
      signal?.addEventListener('abort', abortStartup, { once: true })
      if (signal?.aborted) abortStartup()
      child.once('error', (error) => {
        clearStartupAbort()
        state.stopping = true
        if (state.startupTimer) clearTimeout(state.startupTimer)
        rejectReady(new ImageRuntimeError('startup_failed', 'Unable to start image runtime: ' + error.message, { cause: error }))
      })
      child.once('exit', (code, signal) => {
        clearStartupAbort()
        state.stopping = true
        if (state.startupTimer) clearTimeout(state.startupTimer)
        rejectReady(new ImageRuntimeError('startup_failed', 'Image runtime exited before ready (' + (signal ?? code) + '): ' + stderr.trim(), { retryable: true }))
      })
      child.stdout.on('data', (chunk: Buffer) => {
        state.buffer += chunk.toString('utf8')
        if (Buffer.byteLength(state.buffer, 'utf8') > IMAGE_RUNTIME_MAX_MESSAGE_BYTES) {
          rejectReady(new ImageRuntimeError('invalid_response', 'Image runtime response exceeds the 64 MiB message limit'))
          void this.killChild('SIGKILL', state)
          return
        }
        let newline: number
        while ((newline = state.buffer.indexOf('\n')) >= 0) {
          const line = state.buffer.slice(0, newline).trim()
          state.buffer = state.buffer.slice(newline + 1)
          if (!line) continue
          if (Buffer.byteLength(line, 'utf8') > IMAGE_RUNTIME_MAX_MESSAGE_BYTES) {
            rejectReady(new ImageRuntimeError('invalid_response', 'Image runtime response exceeds the 64 MiB message limit'))
            void this.killChild('SIGKILL')
            return
          }
          let message: unknown
          try { message = JSON.parse(line) } catch { continue }
          if (!message || typeof message !== 'object') continue
          const envelope = message as Record<string, unknown>
          if (envelope['type'] === 'ready') {
            const ready = envelope as unknown as ImageRuntimeReady
            if (ready.protocolVersion !== IMAGE_RUNTIME_PROTOCOL_VERSION || ready.sharpVersion !== IMAGE_RUNTIME_SHARP_VERSION) {
              if (state.startupTimer) clearTimeout(state.startupTimer)
              rejectReady(new ImageRuntimeError('startup_failed', 'Image runtime version handshake failed'))
              void this.killChild('SIGKILL', state)
              return
            }
            if (state.startupTimer) clearTimeout(state.startupTimer)
            clearStartupAbort()
            this.readyVersion = ready.sharpVersion
            resolveReady(ready)
          } else {
            this.handleResponse(state, message as ImageRuntimeResponse)
          }
        }
      })
    })
    this.process = state
    child.once('exit', () => {
      state.stopping = true
      if (this.process === state) delete this.process
      const error = new ImageRuntimeError('runtime_unavailable', 'Image runtime child exited unexpectedly: ' + stderr.trim(), { retryable: true })
      for (const pending of [...this.pending.values()]) {
        if (pending.state !== state) continue
        this.clearPending(pending)
        pending.reject(error)
      }
    })
    return await state.ready
  }

  private handleResponse(state: ChildProcess, message: ImageRuntimeResponse): void {
    if (message.protocolVersion !== IMAGE_RUNTIME_PROTOCOL_VERSION || typeof message.requestId !== 'string') return
    const pending = this.pending.get(message.requestId)
    if (!pending || pending.state !== state) return
    this.clearPending(pending)
    if (message.type === 'result') pending.resolve(message.result)
    else {
      const body: ImageRuntimeErrorBody = message.error
      pending.reject(new ImageRuntimeError(body.code ?? 'operation_failed', body.message ?? 'Image runtime operation failed', {
        retryable: body.retryable ?? false,
        requestId: message.requestId,
      }))
    }
  }

  private clearPending(pending: PendingRequest): void {
    this.pending.delete(pending.request.requestId)
    if (pending.timer) clearTimeout(pending.timer)
    if (pending.abort && pending.onAbort) pending.abort.removeEventListener('abort', pending.onAbort)
  }

  private touchIdle(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer)
    delete this.idleTimer
    if (this.options.idleTimeoutMs <= 0 || this.disposed) return
    this.idleTimer = setTimeout(() => {
      if (this.pending.size === 0) void this.stopChild()
    }, this.options.idleTimeoutMs)
    this.idleTimer.unref()
  }

  private async killChild(signal: NodeJS.Signals, target: ChildProcess | undefined = this.process): Promise<void> {
    if (!target || target.stopping) return
    target.stopping = true
    target.child.kill(signal)
  }

  private async stopChild(): Promise<void> {
    const state = this.process
    if (this.idleTimer) clearTimeout(this.idleTimer)
    delete this.idleTimer
    if (!state) return
    delete this.process
    if (state.stopping) return
    state.stopping = true
    await new Promise<void>((resolvePromise) => {
      let settled = false
      const finish = (): void => {
        if (settled) return
        settled = true
        clearTimeout(force)
        resolvePromise()
      }
      const force = setTimeout(() => { state.child.kill('SIGKILL'); finish() }, 1_000)
      force.unref()
      state.child.once('exit', finish)
      state.child.stdin.end()
      state.child.kill('SIGTERM')
    })
  }

  /** Hard-stops the child immediately and rejects queued/in-flight work. */
  dispose(): Promise<void> {
    if (this.disposePromise) return this.disposePromise
    this.disposed = true
    this.disposePromise = this.disposeClient()
    return this.disposePromise
  }

  private async disposeClient(): Promise<void> {
    if (this.idleTimer) clearTimeout(this.idleTimer)
    this.startupController?.abort(new ImageRuntimeError('disposed', 'Image runtime client has been disposed'))
    const pending = [...this.pending.values()]
    for (const item of pending) {
      this.clearPending(item)
      item.reject(new ImageRuntimeError('disposed', 'Image runtime client has been disposed'))
    }
    await this.startup?.catch(() => undefined)
    const state = this.process
    if (!state) return
    state.stopping = true
    delete this.process
    const child = state.child
    await new Promise<void>((resolvePromise) => {
      let settled = false
      const finish = (): void => {
        if (settled) return
        settled = true
        clearTimeout(force)
        resolvePromise()
      }
      const force = setTimeout(() => {
        child.kill('SIGKILL')
        finish()
      }, 2_000)
      force.unref()
      child.once('exit', finish)
      child.once('error', finish)
      child.kill('SIGKILL')
    })
  }
}
