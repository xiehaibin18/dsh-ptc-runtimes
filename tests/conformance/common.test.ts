/**
 * Shared black-box conformance tests for the Psychoscript and jillclimb PTC
 * providers. The same cases run against both runtimes by default.
 *
 * Image values and special projections are covered by a separate probe.
 */
import { afterEach, describe, expect, it } from 'bun:test'
import { isAbsolute } from 'node:path'
import { createRuntime as createPsychoscriptRuntime } from '../../packages/psychoscript/src/index.ts'
import { createRuntime as createJillclimbRuntime } from '../../packages/jillclimb/src/index.ts'

import type { PtcJsonValue as JsonValue, PtcBindingFunction as BindingFunction, PtcBindingNamespace as BindingNamespace,
  PtcRunRequest as RunRequest, PtcRunSpec as RunSpec, PtcRunResult as RunResult } from '@deepseek-ai/dsh-ptc-runtime'
import type { Runtime as RuntimeHandle, Options as CommonTestOptions } from '../../packages/shared/src/runtime.ts'

interface Provider { name: string; createRuntime: (options?: CommonTestOptions) => RuntimeHandle }

const providers: readonly Provider[] = [
  {
    name: 'psychoscript',
    createRuntime: createPsychoscriptRuntime,
  },
  {
    name: 'jillclimb',
    createRuntime: createJillclimbRuntime,
  },
]

interface Deferred<T> {
  promise: Promise<T>
  resolve: (value: T | PromiseLike<T>) => void
  reject: (reason?: unknown) => void
}

function deferred<T>(): Deferred<T> {
  let resolve!: Deferred<T>['resolve']
  let reject!: Deferred<T>['reject']
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function delay(ms: number): Promise<void> {
  return new Promise<void>((resolve) => { setTimeout(resolve, ms) })
}

const activeRuntimes = new Set<RuntimeHandle>()

function startRuntime(provider: Provider, options?: CommonTestOptions): RuntimeHandle {
  const runtime = provider.createRuntime(options)
  activeRuntimes.add(runtime)
  return runtime
}

function untrackRuntime(runtime: RuntimeHandle): void {
  activeRuntimes.delete(runtime)
}

afterEach(async () => {
  const pending = [...activeRuntimes]
  activeRuntimes.clear()
  for (const runtime of pending) await runtime.dispose()
})

async function exec(runtime: RuntimeHandle, request: RunRequest): Promise<RunResult> {
  const spec = await runtime.resolve(request)
  return await runtime.run(spec)
}

function tools(functions: Record<string, BindingFunction>): BindingNamespace[] {
  return [{
    global: 'tools',
    functions,
    errorClass: { name: 'ToolCallError', memberNameProperty: 'toolName' },
  }]
}

function textOutput(result: RunResult): string {
  return result.output
    .filter((block): block is { type: 'text'; text: string } => block.type === 'text')
    .map(block => block.text)
    .join('')
}

function byteLength(text: string): number {
  return new TextEncoder().encode(text).byteLength
}

async function expectContractRejection(operation: () => unknown): Promise<void> {
  await expect(Promise.resolve().then(operation)).rejects.toThrow()
}

const TEST_TIMEOUT_MS = 20_000

for (const provider of providers) {
  describe(`${provider.name} common conformance`, () => {
    it('resolves default inputs and validates explicit execution choices', async () => {
      const runtime = startRuntime(provider, { timeoutMs: 5_000 })
      const program = '6 * 7'

      const resolved = await runtime.resolve({ program, bindings: [] })
      expect(resolved.program).toBe(program)
      expect(isAbsolute(resolved.cwd)).toBe(true)
      expect(resolved.timeoutMs).not.toBeNull()
      expect(resolved.timeoutMs ?? 0).toBeGreaterThan(0)
      expect(resolved.timeoutMs ?? 0).toBeLessThanOrEqual(5_000)

      const cwd = process.cwd()
      const explicit = await runtime.resolve({ program, bindings: [], cwd, timeoutMs: 1_200 })
      expect(explicit.cwd).toBe(cwd)
      expect(explicit.timeoutMs).toBeGreaterThan(0)
      expect(explicit.timeoutMs).toBeLessThanOrEqual(1_200)

      for (const timeoutMs of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
        await expectContractRejection(() => runtime.resolve({ program, bindings: [], timeoutMs }))
      }
      await expectContractRejection(() => runtime.resolve({ program, bindings: [], cwd: 'relative/dir' }))

      expect(runtime.resolve({ program, bindings: [], timeoutMs: null }).timeoutMs).toBeNull()
      const sandboxPolicy = { mode: 'read-only', workspaceRoot: cwd } as RunSpec['sandboxPolicy']
      await expectContractRejection(() => runtime.resolve({ program, bindings: [], sandboxPolicy }))
    }, TEST_TIMEOUT_MS)

    it('rejects unusable binding declarations as contract misuse before execution', async () => {
      const runtime = startRuntime(provider)
      const calls: string[] = []
      const record: BindingFunction = async () => {
        calls.push('called')
        return null
      }
      const invalid: RunRequest[] = [
        {
          program: '1',
          bindings: [
            { global: 'tools', functions: { read: record } },
            { global: 'tools', functions: { glob: record } },
          ],
        },
        {
          program: '1',
          bindings: [{ global: 'console', functions: { log: record } }],
        },
        {
          program: '1',
          bindings: [{
            global: 'tools',
            functions: { read: record },
            errorClass: { name: 'ToolCallError', memberNameProperty: 'message' },
          }],
        },
        {
          program: '1',
          bindings: [{ global: '1invalid', functions: { read: record } }],
        },
      ]
      for (const request of invalid) {
        await expectContractRejection(async () => {
          const spec = await runtime.resolve(request)
          return await runtime.run(spec)
        })
      }
      expect(calls).toEqual([])
    }, TEST_TIMEOUT_MS)

    it('runs erasable TypeScript with top-level await, Promise.all and a final expression', async () => {
      const runtime = startRuntime(provider)
      let calls = 0
      const echo: BindingFunction = async (args) => {
        calls += 1
        return args as JsonValue
      }
      const result = await exec(runtime, {
        bindings: tools({ read: echo }),
        program: [
          'const base: number = 20;',
          'const double = (value: number): number => value * 2;',
          "const [first, second] = await Promise.all([tools.read({ n: 1 }), tools.read({ n: 2 })]);",
          'const typed: { first: number; second: number } = { first: first.n, second: second.n };',
          '({ total: base + double(typed.first + typed.second), labels: [first, second] })',
        ].join('\n'),
      })
      expect(result.error).toBeUndefined()
      expect(result.value).toEqual({
        total: 26,
        labels: [{ n: 1 }, { n: 2 }],
      })
      expect(calls).toBe(2)
      expect(result.output).toEqual([])
    }, TEST_TIMEOUT_MS)

    it('reports non-erasable TypeScript and top-level return as program exceptions', async () => {
      const runtime = startRuntime(provider)
      const nonErasable = await exec(runtime, { bindings: [], program: 'enum Color { Red }' })
      expect(nonErasable.error?.kind).toBe('exception')
      expect(nonErasable.value).toBeUndefined()

      const topLevelReturn = await exec(runtime, { bindings: [], program: 'return 42' })
      expect(topLevelReturn.error?.kind).toBe('exception')
      expect(topLevelReturn.value).toBeUndefined()
    }, TEST_TIMEOUT_MS)

    it('exposes no Node or Bun globals and cannot load host modules', async () => {
      const runtime = startRuntime(provider)
      const globals = await exec(runtime, {
        bindings: [],
        program: [
          'typeof process',
          'typeof Bun',
          'typeof require',
          'typeof module',
          'typeof exports',
          'typeof Buffer',
          'typeof global',
        ].join(" + ',' + "),
      })
      expect(globals.error).toBeUndefined()
      expect(globals.value).toBe('undefined,undefined,undefined,undefined,undefined,undefined,undefined')

      const attempt = await exec(runtime, {
        bindings: [],
        program: [
          'let loaded = false;',
          "try { await import('node:fs'); loaded = true; } catch { loaded = false; }",
          'loaded',
        ].join('\n'),
      })
      if (attempt.error === undefined) expect(attempt.value).toBe(false)
      else expect(attempt.error.kind).toBe('exception')
    }, TEST_TIMEOUT_MS)

    it('exposes only declared binding members', async () => {
      const runtime = startRuntime(provider)
      let readCalls = 0
      const read: BindingFunction = async (args) => {
        readCalls += 1
        return args as JsonValue
      }
      const result = await exec(runtime, {
        bindings: tools({ read }),
        program: [
          "const value = await tools.read({ path: 'src/index.ts' });",
          "let undeclared = 'called';",
          "try { await tools.glob({ pattern: '**/*.ts' }); } catch { undeclared = 'rejected'; }",
          '({ value, undeclared })',
        ].join('\n'),
      })
      expect(result.error).toBeUndefined()
      expect(result.value).toEqual({ value: { path: 'src/index.ts' }, undeclared: 'rejected' })
      expect(readCalls).toBe(1)
    }, TEST_TIMEOUT_MS)

    it('preserves the completion value and rejects non-lossless completions unless discarded', async () => {
      const runtime = startRuntime(provider)
      const valueResult = await exec(runtime, {
        bindings: [],
        program: '({ nested: [1, true, null, "text"], flag: false })',
      })
      expect(valueResult.error).toBeUndefined()
      expect(valueResult.value).toEqual({ nested: [1, true, null, 'text'], flag: false })

      const invalid = await exec(runtime, { bindings: [], program: '({ present: undefined })' })
      expect(invalid.error?.kind).toBe('invalid-output')
      expect(invalid.value).toBeUndefined()

      const discarded = await exec(runtime, {
        bindings: [],
        discardCompletion: true,
        program: '({ present: undefined })',
      })
      expect(discarded.error).toBeUndefined()
      expect(discarded.value).toBeUndefined()

      const lazy = await exec(runtime, {
        bindings: [],
        discardCompletion: true,
        program: '({ get value() { throw new Error("completion getter ran"); } })',
      })
      expect(lazy.error).toBeUndefined()
      expect(lazy.value).toBeUndefined()
    }, TEST_TIMEOUT_MS)

    it('truncates captured output, keeps execution running and enforces completion output limits', async () => {
      const runtime = startRuntime(provider, { timeoutMs: 5_000, maxOutputBytes: 128 })
      let afterCalls = 0
      const overflow = await exec(runtime, {
        bindings: tools({
          after: async () => {
            afterCalls += 1
            return null
          },
        }),
        program: [
          'inspect("x".repeat(600));',
          'await tools.after({});',
          '42',
        ].join('\n'),
      })
      expect(overflow.error).toBeUndefined()
      expect(overflow.value).toBe(42)
      expect(overflow.outputTruncated).toBe(true)
      expect(afterCalls).toBe(1)
      const captured = textOutput(overflow)
      expect(captured.startsWith('x')).toBe(true)
      expect(byteLength(captured)).toBeLessThanOrEqual(128)

      const oversized = await exec(runtime, { bindings: [], program: '"y".repeat(600)' })
      expect(oversized.error?.kind).toBe('output-limit')
      expect(oversized.value).toBeUndefined()

      const discarded = await exec(runtime, {
        bindings: [],
        discardCompletion: true,
        program: '"y".repeat(600)',
      })
      expect(discarded.error).toBeUndefined()
      expect(discarded.value).toBeUndefined()

      const next = await exec(runtime, { bindings: [], program: '"clean"' })
      expect(next.error).toBeUndefined()
      expect(next.value).toBe('clean')
      expect(next.outputTruncated).toBeUndefined()
      expect(next.output).toEqual([])
    }, TEST_TIMEOUT_MS)

    it('preserves ordered console and inspect output around binding calls', async () => {
      const runtime = startRuntime(provider)
      const read: BindingFunction = async (args) => args as JsonValue
      const result = await exec(runtime, {
        bindings: tools({ read }),
        program: [
          "inspect('first');",
          "const item = await tools.read({ id: 7 });",
          "console.log('second');",
          "inspect('third');",
          'inspect(item.id);',
          "inspect('');",
          "'done'",
        ].join('\n'),
      })
      expect(result.error).toBeUndefined()
      expect(result.value).toBe('done')
      expect(result.outputTruncated).toBeUndefined()
      expect(result.output.every(block => block.type === 'text')).toBe(true)
      expect(textOutput(result)).toBe('first\nsecond\nthird\n7\n\n')
    }, TEST_TIMEOUT_MS)

    it('round-trips binding JSON and maps rejections and invalid values to the namespace error class', async () => {
      const runtime = startRuntime(provider)
      const calls = { read: 0, fail: 0, bad: 0 }
      const read: BindingFunction = async (args) => {
        calls.read += 1
        return args as JsonValue
      }
      const fail: BindingFunction = async () => {
        calls.fail += 1
        throw new Error('denied')
      }
      const bad: BindingFunction = async () => {
        calls.bad += 1
        return { broken: undefined } as unknown as JsonValue
      }
      const input = { path: 'src/a.ts', options: { deep: true, list: [1, 2, null] } }
      const result = await exec(runtime, {
        bindings: tools({ read, fail, bad }),
        program: [
          `const echoed = await tools.read(${JSON.stringify(input)});`,
          'let failure = null;',
          'try { await tools.fail({}); } catch (error) {',
          "  failure = error instanceof ToolCallError ? [error.name, error.toolName, error.message] : ['wrong-class', String(error)];",
          '}',
          'let invalidArgs = null;',
          'try { await tools.read({ path: undefined }); invalidArgs = "called"; } catch (error) {',
          "  invalidArgs = error instanceof ToolCallError ? [error.name, error.toolName] : ['wrong-class', String(error)];",
          '}',
          'let invalidResult = null;',
          'try { await tools.bad({}); invalidResult = "resolved"; } catch (error) {',
          "  invalidResult = error instanceof ToolCallError ? [error.name, error.toolName] : ['wrong-class', String(error)];",
          '}',
          '({ echoed, failure, invalidArgs, invalidResult })',
        ].join('\n'),
      })
      expect(result.error).toBeUndefined()
      expect(result.value).toEqual({
        echoed: input,
        failure: ['ToolCallError', 'fail', expect.stringContaining('denied')],
        invalidArgs: ['ToolCallError', 'read'],
        invalidResult: ['ToolCallError', 'bad'],
      })
      expect(calls).toEqual({ read: 1, fail: 1, bad: 1 })
    }, TEST_TIMEOUT_MS)

    it('injects a distinct error class for each binding namespace', async () => {
      const runtime = startRuntime(provider)
      const result = await exec(runtime, {
        bindings: [
          ...tools({ read: async args => args as JsonValue }),
          {
            global: 'remote',
            functions: { call: async () => { throw new Error('remote denied') } },
            errorClass: { name: 'RemoteCallError', memberNameProperty: 'operation' },
          },
        ],
        program: [
          'let failure = null;',
          'try { await remote.call({}); } catch (error) {',
          '  failure = [',
          '    error instanceof RemoteCallError,',
          '    error.name,',
          '    error.operation,',
          '    error instanceof ToolCallError,',
          "    error.message.includes('remote denied'),",
          '  ];',
          '}',
          'failure',
        ].join('\n'),
      })
      expect(result.error).toBeUndefined()
      expect(result.value).toEqual([true, 'RemoteCallError', 'call', false, true])
    }, TEST_TIMEOUT_MS)

    it('retains state per owner and isolates concurrent owners with the same variable names', async () => {
      const runtime = startRuntime(provider, { timeoutMs: 5_000 })
      const ownerA = {}
      const ownerB = {}
      const bothEntered = deferred<void>()
      let entered = 0
      const wait: BindingFunction = async () => {
        entered += 1
        if (entered === 2) bothEntered.resolve(undefined)
        await bothEntered.promise
        return null
      }
      const [first, second] = await Promise.all([
        exec(runtime, {
          stateOwner: ownerA,
          timeoutMs: 3_000,
          bindings: tools({ wait }),
          program: [
            "const sharedName = 'alpha';",
            'await tools.wait({});',
            'sharedName',
          ].join('\n'),
        }),
        exec(runtime, {
          stateOwner: ownerB,
          timeoutMs: 3_000,
          bindings: tools({ wait }),
          program: [
            "const sharedName = 'beta';",
            'await tools.wait({});',
            'sharedName',
          ].join('\n'),
        }),
      ])
      expect(first.error).toBeUndefined()
      expect(first.value).toBe('alpha')
      expect(second.error).toBeUndefined()
      expect(second.value).toBe('beta')
      expect(entered).toBe(2)

      const readA = await exec(runtime, { stateOwner: ownerA, bindings: [], program: 'sharedName' })
      const readB = await exec(runtime, { stateOwner: ownerB, bindings: [], program: 'sharedName' })
      expect(readA.error).toBeUndefined()
      expect(readA.value).toBe('alpha')
      expect(readB.error).toBeUndefined()
      expect(readB.value).toBe('beta')
    }, TEST_TIMEOUT_MS)

    it('isolates temporary environments from owners and from each other', async () => {
      const runtime = startRuntime(provider)
      const owner = {}
      const resident = await exec(runtime, {
        stateOwner: owner,
        bindings: [],
        program: [
          "const resident = 'owner';",
          "globalThis.resident = 'owner';",
          'resident',
        ].join('\n'),
      })
      expect(resident.error).toBeUndefined()
      expect(resident.value).toBe('owner')

      const temporary = await exec(runtime, {
        bindings: [],
        program: [
          "const temporaryOnly = 'temp';",
          'const before = typeof globalThis.resident;',
          "globalThis.resident = 'escaped';",
          '[before, globalThis.resident].join(",")',
        ].join('\n'),
      })
      expect(temporary.error).toBeUndefined()
      expect(temporary.value).toBe('undefined,escaped')

      const anotherTemporary = await exec(runtime, {
        bindings: [],
        program: '[typeof temporaryOnly, typeof globalThis.resident].join(",")',
      })
      expect(anotherTemporary.error).toBeUndefined()
      expect(anotherTemporary.value).toBe('undefined,undefined')

      const after = await exec(runtime, {
        stateOwner: owner,
        bindings: [],
        program: '[resident, globalThis.resident, typeof temporaryOnly].join(",")',
      })
      expect(after.error).toBeUndefined()
      expect(after.value).toBe('owner,owner,undefined')
    }, TEST_TIMEOUT_MS)

    it('resolves saved binding methods through the current run and rejects revoked tools', async () => {
      const runtime = startRuntime(provider)
      const owner = {}
      let firstCalls = 0
      let secondCalls = 0
      const firstRead: BindingFunction = async (args) => {
        firstCalls += 1
        return { source: 'first', args } as JsonValue
      }
      const secondRead: BindingFunction = async (args) => {
        secondCalls += 1
        return { source: 'second', args } as JsonValue
      }

      const first = await exec(runtime, {
        stateOwner: owner,
        bindings: tools({ read: firstRead }),
        program: [
          'const savedRead = tools.read;',
          "await tools.read({ id: 'first' })",
        ].join('\n'),
      })
      expect(first.error).toBeUndefined()
      expect(first.value).toEqual({ source: 'first', args: { id: 'first' } })
      expect(firstCalls).toBe(1)

      const second = await exec(runtime, {
        stateOwner: owner,
        bindings: tools({ read: secondRead, glob: async () => [] }),
        program: [
          "const direct = await tools.read({ id: 'direct' });",
          "const throughSaved = await savedRead({ id: 'saved' });",
          '({ direct, throughSaved })',
        ].join('\n'),
      })
      expect(second.error).toBeUndefined()
      expect(second.value).toEqual({
        direct: { source: 'second', args: { id: 'direct' } },
        throughSaved: { source: 'second', args: { id: 'saved' } },
      })
      expect(firstCalls).toBe(1)
      expect(secondCalls).toBe(2)

      const revoked = await exec(runtime, {
        stateOwner: owner,
        bindings: tools({ glob: async () => [] }),
        program: [
          "let outcome = 'called';",
          "try { await savedRead({ id: 'revoked' }); } catch { outcome = 'rejected'; }",
          'outcome',
        ].join('\n'),
      })
      expect(revoked.error).toBeUndefined()
      expect(revoked.value).toBe('rejected')
      expect(firstCalls).toBe(1)
      expect(secondCalls).toBe(2)
    }, TEST_TIMEOUT_MS)

    it('release clears an owner environment permanently', async () => {
      const runtime = startRuntime(provider)
      const owner = {}
      const first = await exec(runtime, {
        stateOwner: owner,
        bindings: [],
        program: [
          'const answer = 41;',
          "globalThis.marker = 'retained';",
          'answer + 1',
        ].join('\n'),
      })
      expect(first.error).toBeUndefined()
      expect(first.value).toBe(42)
      const retained = await exec(runtime, {
        stateOwner: owner,
        bindings: [],
        program: '[answer, globalThis.marker].join(",")',
      })
      expect(retained.error).toBeUndefined()
      expect(retained.value).toBe('41,retained')

      await runtime.release(owner)
      expect(runtime.workerStats()).toMatchObject({ total: 0, idle: 0, busy: 0 })
      const afterRelease = await exec(runtime, {
        stateOwner: owner,
        bindings: [],
        program: '[typeof answer, typeof globalThis.marker].join(",")',
      })
      expect(afterRelease.error).toBeUndefined()
      expect(afterRelease.value).toBe('undefined,undefined')

      const recreated = await exec(runtime, {
        stateOwner: owner,
        bindings: [],
        program: 'const answer = 7;\nanswer',
      })
      expect(recreated.error).toBeUndefined()
      expect(recreated.value).toBe(7)

      await runtime.release(owner)
      await runtime.release({})
    }, TEST_TIMEOUT_MS)

    it('reports idle and busy workers and evicts only idle environments without restoring them', async () => {
      const runtime = startRuntime(provider, { timeoutMs: 5_000 })
      expect(runtime.workerStats()).toMatchObject({ total: 0, idle: 0, busy: 0 })
      expect(await runtime.evictIdleWorkers()).toBe(0)

      const ownerA = {}
      const ownerB = {}
      const idle = await exec(runtime, {
        stateOwner: ownerA,
        bindings: [],
        program: "const idleValue = 'A';\nidleValue",
      })
      expect(idle.error).toBeUndefined()
      expect(idle.value).toBe('A')
      expect(runtime.workerStats()).toMatchObject({ total: 1, idle: 1, busy: 0 })

      const entered = deferred<void>()
      const gate = deferred<JsonValue>()
      const wait: BindingFunction = async () => {
        entered.resolve(undefined)
        return await gate.promise
      }
      const active = exec(runtime, {
        stateOwner: ownerB,
        timeoutMs: 5_000,
        bindings: tools({ wait }),
        program: [
          "const busyValue = 'B';",
          'await tools.wait({});',
          'busyValue',
        ].join('\n'),
      })
      await entered.promise
      expect(runtime.workerStats()).toMatchObject({ total: 2, idle: 1, busy: 1 })

      expect(await runtime.evictIdleWorkers()).toBe(1)
      expect(runtime.workerStats()).toMatchObject({ total: 1, idle: 0, busy: 1 })

      // A second eviction sees no idle worker and must not interrupt the active one.
      expect(await runtime.evictIdleWorkers()).toBe(0)
      expect(runtime.workerStats()).toMatchObject({ total: 1, idle: 0, busy: 1 })

      gate.resolve(null)
      const activeResult = await active
      expect(activeResult.error).toBeUndefined()
      expect(activeResult.value).toBe('B')
      expect(runtime.workerStats()).toMatchObject({ total: 1, idle: 1, busy: 0 })

      const retainedBusy = await exec(runtime, {
        stateOwner: ownerB,
        bindings: [],
        program: 'busyValue',
      })
      expect(retainedBusy.error).toBeUndefined()
      expect(retainedBusy.value).toBe('B')

      const evicted = await exec(runtime, {
        stateOwner: ownerA,
        bindings: [],
        program: 'typeof idleValue',
      })
      expect(evicted.error).toBeUndefined()
      expect(evicted.value).toBe('undefined')
    }, TEST_TIMEOUT_MS)

    it('ends hot loops and pending waits at the elapsed deadline and stays usable', async () => {
      const runtime = startRuntime(provider, { timeoutMs: 5_000 })
      const owner = {}
      const warmup = await exec(runtime, { stateOwner: owner, bindings: [], program: '0' })
      expect(warmup.error).toBeUndefined()

      let entered = false
      const loop = await exec(runtime, {
        stateOwner: owner,
        timeoutMs: 500,
        bindings: tools({
          enter: async () => {
            entered = true
            return null
          },
        }),
        program: [
          'await tools.enter({});',
          'for (;;) {}',
        ].join('\n'),
      })
      expect(entered).toBe(true)
      expect(loop.error?.kind).toBe('timeout')
      expect(loop.error?.message ?? '').toMatch(/500/)
      expect(loop.value).toBeUndefined()

      const afterLoop = await exec(runtime, { stateOwner: owner, bindings: [], program: '6 * 7' })
      expect(afterLoop.error).toBeUndefined()
      expect(afterLoop.value).toBe(42)

      const waiting = await exec(runtime, {
        stateOwner: owner,
        timeoutMs: 500,
        bindings: tools({ wait: () => new Promise(() => {}) }),
        program: 'await tools.wait({});',
      })
      expect(waiting.error?.kind).toBe('timeout')
      expect(waiting.error?.message ?? '').toMatch(/500/)

      const afterWait = await exec(runtime, { bindings: [], program: '40 + 2' })
      expect(afterWait.error).toBeUndefined()
      expect(afterWait.value).toBe(42)
    }, TEST_TIMEOUT_MS)

    it('aborts a hot loop, aborts the binding signal and honors an already-aborted signal', async () => {
      const runtime = startRuntime(provider, { timeoutMs: 5_000 })
      const owner = {}
      const warmup = await exec(runtime, { stateOwner: owner, bindings: [], program: '0' })
      expect(warmup.error).toBeUndefined()

      const controller = new AbortController()
      const entered = deferred<void>()
      let calls = 0
      let seenSignal: AbortSignal | undefined
      const enter: BindingFunction = async (_args, signal) => {
        calls += 1
        seenSignal = signal
        entered.resolve(undefined)
        return null
      }
      const pending = exec(runtime, {
        stateOwner: owner,
        timeoutMs: 5_000,
        signal: controller.signal,
        bindings: tools({ enter }),
        program: [
          'await tools.enter({});',
          'for (;;) {}',
        ].join('\n'),
      })
      await entered.promise
      controller.abort('caller canceled')
      const result = await pending
      expect(result.error?.kind).toBe('abort')
      expect(calls).toBe(1)
      expect(seenSignal).toBeDefined()
      expect(seenSignal?.aborted).toBe(true)

      const alive = await exec(runtime, { bindings: [], program: '"still alive"' })
      expect(alive.error).toBeUndefined()
      expect(alive.value).toBe('still alive')

      const early = new AbortController()
      early.abort('already canceled')
      let lateCalls = 0
      const skipped = await exec(runtime, {
        timeoutMs: 2_000,
        signal: early.signal,
        bindings: tools({
          enter: async () => {
            lateCalls += 1
            return null
          },
        }),
        program: [
          'await tools.enter({});',
          "'ran'",
        ].join('\n'),
      })
      expect(skipped.error?.kind).toBe('abort')
      expect(lateCalls).toBe(0)
    }, TEST_TIMEOUT_MS)

    it('aborts while a binding call is pending and ignores its late result in the next run', async () => {
      const runtime = startRuntime(provider, { timeoutMs: 5_000 })
      const owner = {}
      const warmup = await exec(runtime, { stateOwner: owner, bindings: [], program: '0' })
      expect(warmup.error).toBeUndefined()

      const controller = new AbortController()
      const entered = deferred<void>()
      const firstGate = deferred<JsonValue>()
      const secondEntered = deferred<void>()
      const secondGate = deferred<JsonValue>()
      let calls = 0
      let seenSignal: AbortSignal | undefined
      const first = exec(runtime, {
        stateOwner: owner,
        timeoutMs: 2_000,
        signal: controller.signal,
        bindings: tools({
          wait: async (_args, signal) => {
            calls += 1
            seenSignal = signal
            entered.resolve(undefined)
            return await firstGate.promise
          },
        }),
        program: 'await tools.wait({});\n"unreachable"',
      })
      try {
        await entered.promise
        controller.abort('caller canceled')
        const firstResult = await first
        expect(firstResult.error?.kind).toBe('abort')
        expect(calls).toBe(1)
        expect(seenSignal).toBeDefined()
        expect(seenSignal?.aborted).toBe(true)

        const second = exec(runtime, {
          stateOwner: owner,
          timeoutMs: 2_000,
          bindings: tools({
            wait: async () => {
              secondEntered.resolve(undefined)
              return await secondGate.promise
            },
          }),
          program: 'await tools.wait({})',
        })
        await secondEntered.promise
        firstGate.resolve('late')
        await delay(20)
        secondGate.resolve('fresh')
        const secondResult = await second
        expect(secondResult.error).toBeUndefined()
        expect(secondResult.value).toBe('fresh')
        expect(secondResult.output).toEqual([])
      } finally {
        firstGate.resolve('late')
        secondGate.resolve('fresh')
        controller.abort('test cleanup')
      }
    }, TEST_TIMEOUT_MS)

    it('does not dispatch further binding calls after cancellation', async () => {
      const runtime = startRuntime(provider, { timeoutMs: 5_000 })
      const controller = new AbortController()
      let calls = 0
      const result = await exec(runtime, {
        timeoutMs: 3_000,
        signal: controller.signal,
        bindings: tools({
          tick: async () => {
            calls += 1
            if (calls === 1) controller.abort('caller canceled')
            return null
          },
        }),
        program: 'for (let i = 0; i < 1000; i += 1) { await tools.tick({}); }',
      })
      expect(result.error?.kind).toBe('abort')
      await delay(50)
      expect(calls).toBe(1)

      const next = await exec(runtime, { bindings: [], program: '"alive"' })
      expect(next.error).toBeUndefined()
      expect(next.value).toBe('alive')
    }, TEST_TIMEOUT_MS)

    it('dispose aborts active runs, stops workers and rejects later execution', async () => {
      const runtime = startRuntime(provider, { timeoutMs: 5_000 })
      const savedSpec = await runtime.resolve({ program: '1', bindings: [] })
      const owner = {}
      const entered = deferred<void>()
      const wait: BindingFunction = (_args, signal) => new Promise<JsonValue>((resolve) => {
        entered.resolve(undefined)
        if (signal?.aborted) {
          resolve(null)
          return
        }
        signal?.addEventListener('abort', () => { resolve(null) }, { once: true })
      })
      const active = runtime.run(await runtime.resolve({
        stateOwner: owner,
        timeoutMs: 5_000,
        bindings: tools({ wait }),
        program: 'await tools.wait({});\n"after"',
      }))
      await entered.promise
      const disposing = runtime.dispose()
      const activeResult = await active
      expect(activeResult.error?.kind).toBe('abort')
      await disposing
      untrackRuntime(runtime)

      expect(runtime.workerStats()).toMatchObject({ total: 0, idle: 0, busy: 0 })
      await expectContractRejection(() => runtime.resolve({ program: '1', bindings: [] }))
      await expectContractRejection(() => runtime.run(savedSpec))
      expect(() => runtime.registerEnvironmentInitializer('globalThis.late = 1')).toThrow()
    }, TEST_TIMEOUT_MS)

    it('runs one initializer before the first admission with current bindings and disposes it', async () => {
      const runtime = startRuntime(provider, { timeoutMs: 5_000 })
      const owner = {}
      let firstCalls = 0
      let secondCalls = 0
      const firstPing: BindingFunction = async () => {
        firstCalls += 1
        return 'first'
      }
      const secondPing: BindingFunction = async () => {
        secondCalls += 1
        return 'second'
      }
      const remove = runtime.registerEnvironmentInitializer([
        'globalThis.initValue = 40;',
        'globalThis.fromInit = await tools.ping({});',
        'globalThis.initPing = async () => await tools.ping({});',
        ';({ discarded: undefined })',
      ].join('\n'))
      expect(() => runtime.registerEnvironmentInitializer('globalThis.duplicate = 1')).toThrow()

      const first = await exec(runtime, {
        stateOwner: owner,
        bindings: tools({ ping: firstPing }),
        program: '[initValue + 2, fromInit, await initPing()].join(",")',
      })
      expect(first.error).toBeUndefined()
      expect(first.value).toBe('42,first,first')
      expect(firstCalls).toBe(2)
      expect(() => runtime.registerEnvironmentInitializer('globalThis.late = 1')).toThrow()

      const second = await exec(runtime, {
        stateOwner: owner,
        bindings: tools({ ping: secondPing }),
        program: '[await initPing(), fromInit].join(",")',
      })
      expect(second.error).toBeUndefined()
      expect(second.value).toBe('second,first')
      expect(firstCalls).toBe(2)
      expect(secondCalls).toBe(1)

      await remove()
      await remove()
      const afterRemove = await exec(runtime, {
        stateOwner: owner,
        bindings: [],
        program: 'typeof initValue',
      })
      expect(afterRemove.error).toBeUndefined()
      expect(afterRemove.value).toBe('undefined')
    }, TEST_TIMEOUT_MS)

    it('discards an environment whose initializer fails without running the program', async () => {
      const runtime = startRuntime(provider, { timeoutMs: 5_000 })
      const owner = {}
      let initializeCalls = 0
      let programCalls = 0
      runtime.registerEnvironmentInitializer([
        'globalThis.partial = (globalThis.partial ?? 0) + 1;',
        'await tools.initialize({});',
      ].join('\n'))
      const initialize: BindingFunction = async () => {
        initializeCalls += 1
        if (initializeCalls === 1) throw new Error('setup failed')
        return null
      }
      const program: BindingFunction = async () => {
        programCalls += 1
        return null
      }

      const failed = await exec(runtime, {
        stateOwner: owner,
        bindings: tools({ initialize, program }),
        program: 'await tools.program({})',
      })
      expect(failed.error?.kind).toBe('exception')
      expect(failed.error?.message ?? '').toContain('setup failed')
      expect(initializeCalls).toBe(1)
      expect(programCalls).toBe(0)

      const retried = await exec(runtime, {
        stateOwner: owner,
        bindings: tools({ initialize, program }),
        program: 'partial',
      })
      expect(retried.error).toBeUndefined()
      expect(retried.value).toBe(1)
      expect(initializeCalls).toBe(2)
      expect(programCalls).toBe(0)
    }, TEST_TIMEOUT_MS)

    it('cancels active runs and clears environments when the initializer disposer runs', async () => {
      const runtime = startRuntime(provider, { timeoutMs: 5_000 })
      const owner = {}
      const remove = runtime.registerEnvironmentInitializer('globalThis.helper = 42;')
      const first = await exec(runtime, { stateOwner: owner, bindings: [], program: 'helper' })
      expect(first.error).toBeUndefined()
      expect(first.value).toBe(42)

      const entered = deferred<void>()
      const wait: BindingFunction = (_args, signal) => new Promise<JsonValue>((resolve) => {
        entered.resolve(undefined)
        if (signal?.aborted) {
          resolve(null)
          return
        }
        signal?.addEventListener('abort', () => { resolve(null) }, { once: true })
      })
      const active = exec(runtime, {
        stateOwner: owner,
        timeoutMs: 2_000,
        bindings: tools({ wait }),
        program: 'await tools.wait({});\n"after"',
      })
      await entered.promise
      const removing = remove()
      try {
        const result = await active
        expect(result.error?.kind).toBe('abort')
        await removing
      } finally {
        await remove()
      }

      const next = await exec(runtime, {
        stateOwner: owner,
        bindings: [],
        program: 'typeof helper',
      })
      expect(next.error).toBeUndefined()
      expect(next.value).toBe('undefined')
    }, TEST_TIMEOUT_MS)

    it('fails over-budget binding messages as protocol failures without corrupting later runs', async () => {
      const runtime = startRuntime(provider, { timeoutMs: 5_000, maxMessageBytes: 1_024 })
      let calls = 0
      const oversizedArgs = await exec(runtime, {
        bindings: tools({
          read: async () => {
            calls += 1
            return null
          },
        }),
        program: "await tools.read({ path: 'x'.repeat(4096) })",
      })
      expect(oversizedArgs.error?.kind).toBe('protocol')
      expect(calls).toBe(0)

      const oversizedResult = await exec(runtime, {
        bindings: tools({
          read: async () => {
            calls += 1
            return 'y'.repeat(4096)
          },
        }),
        program: 'await tools.read({})',
      })
      expect(oversizedResult.error?.kind).toBe('protocol')
      expect(calls).toBe(1)

      const next = await exec(runtime, { bindings: [], program: '6 * 7' })
      expect(next.error).toBeUndefined()
      expect(next.value).toBe(42)
    }, TEST_TIMEOUT_MS)
  })
}
