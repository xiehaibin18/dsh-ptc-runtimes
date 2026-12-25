/** Fault-injection conformance tests for the shared Runtime and its deliberately faulty script child. */
import { afterEach, describe, expect, it } from 'bun:test'
import { resolve } from 'node:path'
import { Runtime, type Options } from '../../packages/shared/src/runtime.ts'
import type { PtcBindingFunction as BindingFunction, PtcBindingNamespace as BindingNamespace, PtcRunRequest as RunRequest, PtcRunResult as RunResult } from '@deepseek-ai/dsh-ptc-runtime'

const fixture = resolve(import.meta.dir, '../fixtures/fault.ts')
const cwd = process.cwd()
const active = new Set<Runtime>()
const TEST_TIMEOUT_MS = 20_000

function start(options: Options = {}): Runtime {
  const runtime = new Runtime({ executable: process.execPath, args: [fixture], cwd, instructions: 'Scripted fault fixture.' }, options)
  active.add(runtime)
  return runtime
}
function delay(ms: number): Promise<void> { return new Promise(resolveDelay => { setTimeout(resolveDelay, ms) }) }
function tools(functions: Record<string, BindingFunction>): BindingNamespace[] { return [{ global: 'tools', functions }] }
function exec(runtime: Runtime, request: RunRequest): Promise<RunResult> { return runtime.run(runtime.resolve(request)) }
function counter() {
  const state = { calls: 0 }
  const charge: BindingFunction = async () => { state.calls += 1; return null }
  return { state, charge }
}

afterEach(async () => {
  const pending = [...active]
  active.clear()
  for (const runtime of pending) await runtime.dispose()
})

describe('shared runtime fault conformance', () => {
  it('maps worker exit during a call to worker-exit, never replays and recovers fresh owner state', async () => {
    const lost: object[] = []
    const runtime = start({ timeoutMs: 5_000, onStateLost: (owner) => { lost.push(owner) } })
    const owner = {}
    const { state, charge } = counter()
    expect((await exec(runtime, { stateOwner: owner, bindings: [], program: 'increment' })).value).toBe(1)
    expect((await exec(runtime, { stateOwner: owner, bindings: [], program: 'increment' })).value).toBe(2)
    expect(runtime.workerStats()).toMatchObject({ total: 1, idle: 1, busy: 0 })
    const faulted = await exec(runtime, { stateOwner: owner, bindings: tools({ charge }), program: 'exit-in-call' })
    expect(faulted.error?.kind).toBe('worker-exit')
    expect(faulted.value).toBeUndefined()
    expect(faulted.output).toEqual([])
    expect(state.calls).toBe(1)
    expect(lost).toHaveLength(1)
    expect(lost[0]).toBe(owner)
    expect(runtime.workerStats()).toMatchObject({ total: 0, idle: 0, busy: 0 })
    const recovered = await exec(runtime, { stateOwner: owner, bindings: [], program: 'increment' })
    expect(recovered.error).toBeUndefined()
    expect(recovered.value).toBe(1)
    await delay(30)
    expect(state.calls).toBe(1)
    expect(lost).toHaveLength(1)
  }, TEST_TIMEOUT_MS)

  it('rejects malformed, forged, oversized and unissued-image frames as protocol failures without dispatch', async () => {
    const runtime = start({ timeoutMs: 5_000, maxMessageBytes: 1_024 })
    const { state, charge } = counter()
    for (const program of ['malformed-json', 'unknown-packet', 'mismatched-run', 'unknown-image', 'oversized']) {
      const result = await exec(runtime, { bindings: tools({ charge }), program })
      expect(result.error?.kind).toBe('protocol')
      expect(result.value).toBeUndefined()
      expect(result.output).toEqual([])
    }
    expect(state.calls).toBe(0)
    const healthy = await exec(runtime, { bindings: [], program: 'still-alive' })
    expect(healthy.error).toBeUndefined()
    expect(healthy.value).toBe('still-alive')
  }, TEST_TIMEOUT_MS)

  it('rejects duplicate call frames after one dispatch and stays usable', async () => {
    const runtime = start({ timeoutMs: 5_000 })
    const { state, charge } = counter()
    const result = await exec(runtime, { bindings: tools({ charge }), program: 'duplicate-call' })
    expect(result.error?.kind).toBe('protocol')
    expect(result.value).toBeUndefined()
    await delay(30)
    expect(state.calls).toBe(1)
    const next = await exec(runtime, { bindings: tools({ charge }), program: 'next' })
    expect(next.error).toBeUndefined()
    expect(next.value).toBe('next')
    await delay(30)
    expect(state.calls).toBe(1)
  }, TEST_TIMEOUT_MS)

  it('drops retained owner state and reports one loss after a protocol fault', async () => {
    const lost: object[] = []
    const runtime = start({ timeoutMs: 5_000, onStateLost: (owner) => { lost.push(owner) } })
    const owner = {}
    expect((await exec(runtime, { stateOwner: owner, bindings: [], program: 'increment' })).value).toBe(1)
    const faulted = await exec(runtime, { stateOwner: owner, bindings: [], program: 'unknown-image' })
    expect(faulted.error?.kind).toBe('protocol')
    expect(faulted.output).toEqual([])
    expect(lost).toHaveLength(1)
    expect(lost[0]).toBe(owner)
    const recovered = await exec(runtime, { stateOwner: owner, bindings: [], program: 'increment' })
    expect(recovered.error).toBeUndefined()
    expect(recovered.value).toBe(1)
    expect(lost).toHaveLength(1)
  }, TEST_TIMEOUT_MS)
})
