import type { On, SessionMessage, TurnStepChunk, TurnStepResult } from 'claude-code'
import { expect, mock, test } from 'claude-code/testing'
import type { Engine, MockClock, Plugin } from 'claude-code/testing'

import { agentDescription, aliasOf, aliasOfType, approvalAnswer, approvalOptions, bridgeTarget, codexVersionError, configDirs, describeAgent, effectiveDefaults, effortFor, listText, MIN_CODEX_VERSION, modelEffortError, modelFor, parseProjectConfig, nodeOptionPreloads, oldBuildNotice, parseHeader, permissionsFor, resultText, shortCommand, drainedPointer, IDLE_NOTIFICATION_LIMITS, teammateAnswer, TEAMMATE_REPORT_JSON_LIMIT, TEAMMATE_REPORT_LIMIT, TOOL_SPECS, UPDATE_HINT, withoutPreloads, wrapperAnswer, isCapacityFailure } from '../hooks/model'
import type { CodexAgent } from '../types'

// A fake bridge: the relay's stdout is a queue the test pushes NDJSON into,
// and its HTTP endpoints are answered by an `http.fetch` hook. Beneath the
// plugin, the test stands for the engine: the Agent tool's spawn, the agent
// list, SendMessage's delivery and a Claude model's turn.step.

type Rpc = { method: string; params: Record<string, unknown> }

type Fake = {
  argv: readonly string[]
  /** The environment each bridge spawn set over the host's, in order. */
  spawnEnvs: (Record<string, string> | undefined)[]
  /** What the relay writes: stdout text, or a stderr piece. */
  queue: (string | { stderr: string })[]
  closed: boolean
  /** How the relay ends once closed. */
  exitCode: number
  /** The host's environment, as $.env.get reads it. */
  env: Record<string, string>
  wake: () => void
  rpcs: Rpc[]
  /** Methods whose next call the fake app-server answers with this error. */
  rpcErrors: Record<string, string>
  replies: Record<string, unknown>[]
  waits: Record<string, unknown>[]
  /** What the engine's spawn received, and the agentIds it hands out in turn. */
  spawned: Record<string, unknown>[]
  agentIds: string[]
  /** Makes the engine's spawn throw this. */
  spawnError: string | null
  /** What the engine's agent list answers. */
  agentList: { id: string; type: string; name?: string; teammateId?: string }[]
  /** The agent lists the plugin sent the bridge (/roster), in order. */
  rosters: string[]
  /** SendMessage deliveries that reached the engine beneath the plugin. */
  delivered: { to: string; text: string }[]
  /** What the engine's session.messages answers per agent. */
  messages: Record<string, SessionMessage[]>
  messagesDeny: string | null
  tools: string[]
  /** Model requests that reached a Claude model beneath the plugin. */
  modelSteps: number
  asked: string[]
  /** The option labels each dialog offered. */
  askedOptions: string[][]
  /** Files the fake fs holds, by absolute path. */
  files: Record<string, string>
  /** What the AskUserQuestion dialog answers; null dismisses it. */
  askAnswer: string | null
  waitAnswer: Record<string, unknown>
  /** Answers for the next /wait polls, before waitAnswer. */
  waitQueue: Record<string, unknown>[]
  turnCount: number
  registeredAgents: Record<string, unknown>[]
  store: Record<string, unknown>
  disk: Record<string, CodexAgent>
  /** Where each bridge fetch went: `<socketPath> <url>`. */
  targets: string[]
  /** Transcript lines and toasts the person saw. */
  shown: string[]
  /** Every ui.log line but debug ones. */
  logs: string[]
  /** The debug ui.log lines. */
  debugLogs: string[]
  /** What model/list answers: [id, efforts, service tier ids (absent: no serviceTiers field, as an older CLI)], in any order. */
  models: [string, string[], string[]?][]
  clock: MockClock
  /** Bridge paths whose fetch the host refuses with this message, as a dead connection does. */
  fetchErrors: Record<string, string>
  /** Like fetchErrors, for the next fetch of the path only. */
  fetchErrorsOnce: Record<string, string>
  /** Bridge paths whose fetch waits for this promise first. */
  fetchHolds: Record<string, Promise<void>>
  /** Daemon sockets whose fetches the host refuses, as a daemon that exited does. */
  deadSockets: string[]
  /** Makes the engine's agent list fail with this. */
  listError: string | null
  /** Makes every store write fail with this, as a store lock another session holds does. */
  storeError: string | null
  /** Relay starts that exit at once, before any output. */
  failStarts: number
  /** Makes $.process.run (the plugin's budget-free pauses) fail with this. */
  processRunError: string | null
  /** Per thread, how many of its turn/start requests the daemon refuses, as a dead connection does. */
  turnStartRefusals: Record<string, number>
  /** What /subagents answers: the running turns of the sub-agents a job's thread spawned, by thread. */
  subAgents: Record<string, string>
  /** Tool calls the plugin made as an agent ($.agent.call), in order. */
  agentCalls: { tool: string; input: Record<string, unknown>; agentId?: string }[]
  /** Makes the next $.agent.call refused with this, as a permission rule, sec-default or auto mode refuses one. */
  agentCallDeny: string | null
  /** Makes the next $.agent.call's tool answer this error, as SendMessage's own failure does. */
  agentCallError: string | null
  /** Makes the next $.agent.call's SendMessage answer that a session.send hook refused it, with this reason. */
  agentCallNotSent: string | null
  /** Holds each $.agent.call until this settles: what happens while a relay waits on a verdict. */
  agentCallHold: Promise<void> | null
  /** $.agent.calls a stop cut, which resolved { deny } with the signal aborted. */
  agentCallCuts: number
  /** How many $.agent.calls, counted from the first, pass agentCallHold before it holds. */
  agentCallsUnheld: number
  /** The person's stop: once it settles, a stopper plugin ends the step in flight (STOP_PATH). */
  stop: Promise<void> | null
  /** The agent.list call, counted from the next, that fails once (1 is the next one). */
  listFailsAt: number
}

/** The engine resolves a path on the host's root: on Windows '/work/x' arrives as 'C:\work\x'. */
const posixPath = (path: string) => path.replace(/^[A-Za-z]:/, '').replaceAll('\\', '/')

const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max']

function fakeBridge(on: On, stored: Record<string, unknown> = {}, files: Record<string, string> = {}, disk: Record<string, CodexAgent> = {}, now = 1_000_000): Fake {
  const fake: Fake = {
    argv: [],
    spawnEnvs: [],
    queue: [],
    closed: false,
    exitCode: 0,
    env: {},
    wake: () => undefined,
    rpcs: [],
    rpcErrors: {},
    replies: [],
    waits: [],
    spawned: [],
    agentIds: ['a1', 'a2', 'a3'],
    spawnError: null,
    agentList: [],
    rosters: [],
    delivered: [],
    messages: {},
    messagesDeny: null,
    // The session's tool pool, as the engine lists it: never a subagent's SubagentHandback.
    tools: [],
    modelSteps: 0,
    asked: [],
    askedOptions: [],
    files: { ...files },
    askAnswer: 'Allow once',
    waitAnswer: { status: 'timeout' },
    turnCount: 0,
    waitQueue: [],
    fetchHolds: {},
    deadSockets: [],
    registeredAgents: [],
    store: { ...stored },
    disk: JSON.parse(JSON.stringify(disk)),
    targets: [],
    shown: [],
    logs: [],
    debugLogs: [],
    models: [
      ['gpt-6-luna', EFFORTS, ['priority']],
      ['gpt-6.1-sol', [...EFFORTS, 'ultra'], ['priority', 'ultrafast']],
    ],
    clock: mock.clock(on, { now }),
    fetchErrors: {},
    fetchErrorsOnce: {},
    listError: null,
    storeError: null,
    failStarts: 0,
    processRunError: null,
    turnStartRefusals: {},
    subAgents: {},
    agentCalls: [],
    agentCallDeny: null,
    agentCallError: null,
    agentCallNotSent: null,
    agentCallHold: null,
    agentCallCuts: 0,
    agentCallsUnheld: 0,
    stop: null,
    listFailsAt: 0,
  }
  // The engine beneath the plugin.
  on('session.start', (_$, e) => ({ cwd: e.cwd }))
  on('turn.complete', (_$, e) => ({ text: e.answer }))
  on('tool.register', (_$, e) => ({ value: { tool: `mcp__codex__${e.name}` } }))
  on('agent.register', (_$, e) => {
    fake.registeredAgents.push(JSON.parse(JSON.stringify(e)))
    return { value: { agent: `codex:${e.name}` } }
  })
  on('agent.spawn', (_$, e) => {
    fake.spawned.push(JSON.parse(JSON.stringify(e)))
    if (fake.spawnError !== null) throw new Error(fake.spawnError)
    // A resumed subagent keeps its id.
    const resume = (e as { resume?: { agentId: string } }).resume
    if (resume) return { model: 'claude-haiku-4-5', agentId: resume.agentId }
    const agentId = fake.agentIds.shift() as string
    fake.agentList.push({ id: agentId, type: e.subagentType, ...(e.name ? { name: e.name } : {}) })
    return { model: 'claude-haiku-4-5', agentId }
  })
  on('agent.list', () => (fake.listError !== null || (fake.listFailsAt > 0 && --fake.listFailsAt === 0) ? { deny: fake.listError ?? 'agent list unavailable' } : {
    value: fake.agentList.map(agent => ({ ...agent, description: '', status: 'running' as const, kind: 'local_agent' as const, taskStatus: 'running' as const, label: '', startTime: 0, cwd: '/work', tokenCount: 0, tokenSamples: [], hasRow: true })),
  }))
  on('session.messages', (_$, e) => fake.messagesDeny ? { value: { deny: fake.messagesDeny } } : { value: fake.messages[(e as { agentId?: string }).agentId ?? ''] ?? [] })
  on('tool.list', () => ({ value: fake.tools.map(name => ({ name, description: '', mcp: false })) }))
  // $.ui.ask's AskUserQuestion is the dialog itself: allowed here, so the test engine's
  // headless decider does not deny it before the tool.call hook below answers as the person.
  on('tool.check', { tool: 'AskUserQuestion' }, () => ({ decision: 'allow' as const, reason: 'the person answers below' }))
  on('tool.check', () => ({ decision: 'ask' as const, reason: 'beneath' }))
  on('session.receive', (_$, e) => ({ text: e.text }))
  on('session.send', (_$, e) => {
    fake.delivered.push({ to: e.to, text: e.text })
    return { isDelivered: true as const }
  })
  // An agent's own tool call ($.agent.call): a refusal resolves { deny }, as the engine's does, and so
  // does a call the caller's signal cut while it waited on a verdict. The SendMessage tool's delivery
  // (session.send from that agent's loop) is a test's own step: a hook here calls nothing on $.
  on('agent.call', async (_$, e, next) => {
    fake.agentCalls.push({ tool: e.tool, input: JSON.parse(JSON.stringify(e.input)), ...(e.agentId === undefined ? {} : { agentId: e.agentId }) })
    const isHeld = fake.agentCalls.length > fake.agentCallsUnheld
    if (fake.agentCallHold && isHeld && !next.signal.aborted) await Promise.race([fake.agentCallHold, new Promise<void>(resolve => next.signal.addEventListener('abort', () => resolve(), { once: true }))])
    if (next.signal.aborted) {
      fake.agentCallCuts += 1
      return { value: { deny: 'The SendMessage call was stopped' } }
    }
    const deny = fake.agentCallDeny
    const error = fake.agentCallError
    fake.agentCallDeny = null
    fake.agentCallError = null
    if (deny !== null) return { value: { deny } }
    if (error !== null) return { value: { isError: true as const, result: error, text: error } }
    const notSent = fake.agentCallNotSent
    fake.agentCallNotSent = null
    // A session.send hook's refusal: SendMessage answers success false, and no isError (checked live on 2.1.333).
    if (notSent !== null) {
      const result = { success: false, message: `Not sent: a plugin hook refused it (${notSent}).` }
      return { value: { result, text: JSON.stringify(result) } }
    }
    return { value: { result: { success: true }, text: 'Message sent' } }
  })
  on('turn.step', async function* (_$, e) {
    fake.modelSteps += 1
    yield { kind: 'text' as const, index: 0, text: 'from Claude' }
    return { turnId: e.turnId, index: e.index, answer: 'from Claude', toolUses: [], stopReason: 'end_turn' as const, usage: null }
  })
  on('session.id', () => ({ value: 'session-1' }))
  on('session.cwd', () => ({ value: '/work/app' }))
  on('session.root', () => ({ value: '/work' }))
  on('fs.exists', (_$, e) => ({ value: posixPath(e.path) in fake.files }))
  on('fs.read', async (_$, e) => {
    // A stopper plugin's wait for the person's stop: refused at once while the test holds no stop.
    if (posixPath(e.path) === STOP_PATH) {
      if (fake.stop === null) return { deny: 'no stop' }
      await fake.stop
      return { value: '' }
    }
    return posixPath(e.path) in fake.files ? { value: fake.files[posixPath(e.path)] as string } : { deny: `no file ${e.path}` }
  })
  on('ui.log', (_$, e) => {
    if (e.to === 'transcript') fake.shown.push(e.text)
    if (e.to !== 'debug') fake.logs.push(e.text)
    else fake.debugLogs.push(e.text)
    return { value: undefined }
  })
  on('ui.toast', (_$, e) => {
    fake.shown.push(`toast: ${e.text}`)
    return { value: undefined }
  })

  // The store, answered here so the test can read what the plugin mirrors into it.
  on('store.get', (_$, e) => ({ value: fake.store[e.key] }))
  on('store.set', (_$, e) => {
    if (fake.storeError !== null) return { deny: fake.storeError }
    fake.store[e.key] = JSON.parse(JSON.stringify(e.value))
    return { value: undefined }
  })

  on('env.get', (_$, e) => ({ value: fake.env[e.name] }))
  // The plugin's budget-free pauses (node sleeping in a child) end at once here.
  on('process.run', () => (fake.processRunError !== null ? { deny: fake.processRunError } : {
    value: { exitCode: 0, stdout: '', stderr: '', isStdoutTruncated: false, isStderrTruncated: false },
  }))
  on('process.spawn', async function* (_$, e) {
    fake.argv = e.argv
    fake.spawnEnvs.push(e.env ? { ...e.env } : undefined)
    if (fake.failStarts > 0) {
      fake.failStarts -= 1
      return { value: { code: 1, signal: null } }
    }
    for (;;) {
      const text = fake.queue.shift()
      if (typeof text === 'object') {
        yield { stream: 'stderr' as const, text: text.stderr }
        continue
      }
      if (text !== undefined) {
        yield { stream: 'stdout' as const, text }
        continue
      }
      if (fake.closed) return { value: { code: fake.exitCode, signal: null } }
      await new Promise<void>(resolve => (fake.wake = resolve))
    }
  })

  const answer = (rpc: Rpc): unknown => {
    switch (rpc.method) {
      case 'model/list':
        return {
          data: fake.models.map(([id, efforts, tiers]) => ({
            id,
            supportedReasoningEfforts: efforts.map(reasoningEffort => ({ reasoningEffort })),
            ...(tiers ? { serviceTiers: tiers.map(tier => ({ id: tier, name: tier, description: '' })), defaultServiceTier: null } : {}),
          })),
          nextCursor: null,
        }
      case 'thread/start':
        return { thread: { id: `th-${fake.rpcs.filter(one => one.method === 'thread/start').length}` }, model: rpc.params.model }
      case 'turn/start':
        fake.turnCount += 1
        return { turn: { id: `turn-${fake.turnCount}` } }
      default:
        return {}
    }
  }

  on('http.fetch', async (_$, e) => {
    fake.targets.push(`${e.init?.socketPath ?? ''} ${e.url}`)
    // A Windows bridge's paths sit under its secret (see the Windows test).
    const path = new URL(e.url).pathname.replace(/^\/s3cret(?=\/)/, '')
    const raw = e.init?.body
    const body = JSON.parse(typeof raw === 'string' ? raw : '{}') as Record<string, unknown>
    const hold = fake.fetchHolds[path]
    if (hold) await hold
    if (fake.deadSockets.includes(e.init?.socketPath ?? '')) return { deny: 'connect ECONNREFUSED' }
    const refused = fake.fetchErrors[path] ?? fake.fetchErrorsOnce[path]
    delete fake.fetchErrorsOnce[path]
    if (refused !== undefined) return { deny: refused }
    let reply: unknown = { ok: true }
    if (path === '/registry/read') {
      const ids = (body.ids ?? []) as string[]
      reply = { agents: Object.fromEntries(Object.values(fake.disk).filter(agent => agent.sessionId === body.sessionId || ids.includes(agent.id) || agent.id === body.ref || agent.name === body.ref).map(agent => [agent.id, agent])) }
    }
    if (path === '/registry/write') {
      const agent = body.agent as CodexAgent
      if (!fake.disk[agent.id] || fake.disk[agent.id]!.updatedAt <= agent.updatedAt) fake.disk[agent.id] = JSON.parse(JSON.stringify(agent))
    }
    if (path === '/rpc') {
      const rpc = { method: String(body.method), params: (body.params ?? {}) as Record<string, unknown> }
      const threadId = String(rpc.params.threadId)
      if (rpc.method === 'turn/start' && (fake.turnStartRefusals[threadId] ?? 0) > 0) {
        fake.turnStartRefusals[threadId] = (fake.turnStartRefusals[threadId] ?? 0) - 1
        return { deny: 'connect ECONNREFUSED 127.0.0.1:5001' }
      }
      fake.rpcs.push(rpc)
      const error = fake.rpcErrors[rpc.method]
      if (error !== undefined) {
        delete fake.rpcErrors[rpc.method]
        reply = { error: { message: error } }
      } else reply = { result: answer(rpc) }
    }
    if (path === '/subagents') reply = { active: fake.subAgents }
    if (path === '/reply') fake.replies.push(body)
    if (path === '/roster') fake.rosters.push(String(body.text))
    if (path === '/wait') {
      fake.waits.push(body)
      reply = fake.waitQueue.shift() ?? fake.waitAnswer
    }
    return { value: { status: 200, ok: true, headers: {}, text: JSON.stringify(reply) } }
  })

  on('tool.call', { tool: 'AskUserQuestion' }, (_$, e) => {
    const question = String((e as unknown as { questions: { question: string }[] }).questions[0]?.question)
    fake.asked.push(question)
    const options = (e as unknown as { questions: { options: { label: string }[] }[] }).questions[0]?.options ?? []
    fake.askedOptions.push(options.map(option => option.label))
    if (fake.askAnswer === null) return { deny: 'dismissed' }
    return { result: { questions: (e as unknown as { questions: never[] }).questions, answers: { [question]: fake.askAnswer } } }
  })

  return fake
}

const push = (fake: Fake, event: unknown) => {
  fake.queue.push(`${JSON.stringify(event)}\n`)
  fake.wake()
}

const note = (method: string, params: Record<string, unknown>) => ({ type: 'notification', method, params })

const done = (fake: Fake) => {
  fake.closed = true
  fake.wake()
}

/** Polls `check`, letting the event loop settle between polls. */
async function until(fake: Fake, check: () => Promise<boolean>, what: string): Promise<void> {
  for (let i = 0; i < 100; i += 1) {
    if (await check()) return
    await fake.clock.settle()
  }
  throw new Error(`timed out waiting for ${what}`)
}

const agentsOf = async (fake: Fake) => (fake.store.agents ?? {}) as Record<string, Record<string, unknown>>

async function start($: Engine, fake: Fake, ready: Record<string, unknown> = {}) {
  await $.session.start({ cwd: '/work', surface: 'terminal', isInteractive: true })
  // Split across pieces: the plugin must buffer until the newline.
  const line = JSON.stringify({ type: 'ready', socket: '/tmp/cxb-test/s', reattached: false, active: {}, ...ready })
  fake.queue.push(line.slice(0, 10), `${line.slice(10)}\n`)
  fake.wake()
}

let spawnCount = 0

/** What the Agent tool hands `agent.spawn` for a call; each call names a new agent. */
const spawnInput = (prompt: string, extra: Record<string, unknown> = {}) => ({
  tool_use_id: 'toolu_test',
  prompt,
  description: 'Sleep a while',
  name: `job_${(spawnCount += 1)}`,
  subagentType: 'codex:luna',
  provider: { plugin: 'engine', tier: 'core' as const },
  parentModel: 'claude-opus-5-5',
  background: true,
  fork: false,
  ...extra,
})

/** SendMessage from the main loop's model. */
const send = ($: Engine, to: string, text: string) => $.session.send({ to, text, origin: { kind: 'model' } })

/** The Agent tool starting a codex:luna agent, as the engine raises it. */
async function spawn($: Engine, fake: Fake, prompt = 'sleep 20', extra: Record<string, unknown> = {}) {
  const spawned = await $.agent.spawn(spawnInput(prompt, extra))
  expect(spawned.deny).toBeUndefined()
  // The record and the first turn are written once the spawn hook returned.
  await fake.clock.settle()
  return (await agentsOf(fake))[spawned.agentId as string] as Record<string, unknown>
}

/** One model request of a loop: the chunks it yielded and its result. */
async function step($: Engine, agentId: string, index = 0, turnId = `t-${agentId}`): Promise<{ chunks: TurnStepChunk[]; result: TurnStepResult }> {
  const stream = $.turn.step({ turnId, index, model: 'claude-haiku-4-5', messageCount: 1, agentId })
  const chunks: TurnStepChunk[] = []
  for (;;) {
    const next = await stream.next()
    if (next.done) return { chunks, result: next.value }
    chunks.push(next.value)
  }
}

const awaitCall = ($: Engine, agentId: string) => $.tool.call({ tool: 'mcp__codex__codex_await', agentId } as never)

/** The JSON arguments a tool step streamed. */
const inputOf = (chunks: TurnStepChunk[]) =>
  JSON.parse(chunks.filter(chunk => chunk.kind === 'input').map(chunk => (chunk as { json: string }).json).join('')) as Record<string, unknown>

/** The report a wrapper's final step hands back. */
async function finalOf($: Engine, agentId: string, index = 0): Promise<unknown> {
  const { chunks } = await step($, agentId, index)
  expect(chunks[0]).toMatchObject({ kind: 'tool', name: 'SubagentHandback' })
  return inputOf(chunks).message
}

const completed = (id: string, text: string) => ({ status: 'completed', turn: { id, status: 'completed', items: [{ type: 'agentMessage', text, phase: 'final_answer' }] } })

const CODEX_DEFAULT = '/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex'
const NODE_DEFAULT = '/opt/homebrew/bin/node'

test('configured binaries missing from disk fall back to node and codex on PATH', async ($, on) => {
  const fake = fakeBridge(on)
  await start($, fake)
  expect(fake.argv[0]).toBe('node')
  expect(fake.argv[2]).toBe('codex')
  done(fake)
})

test('registers one native agent type per model alias, run on haiku with codex_await and SendMessage', async ($, on) => {
  const fake = fakeBridge(on, {}, { '/work/.claude/codex.json': JSON.stringify({ effort: 'medium' }) })
  await start($, fake)
  expect(fake.registeredAgents.map(spec => spec.name)).toEqual(['luna', 'sol', 'astra', 'terra'])
  for (const spec of fake.registeredAgents) {
    expect(spec).toMatchObject({ tools: ['mcp__codex__codex_await', 'SendMessage', 'SubagentHandback'], model: 'haiku', background: true, omitClaudeMd: true, permissionMode: 'default' })
  }
  const luna = String(fake.registeredAgents[0]?.description)
  expect(luna).toContain('the newest Luna model, effort medium.')
  expect(luna).toContain('effort: low|medium|high|xhigh|max"')
  expect(String(fake.registeredAgents[1]?.description)).toContain('|ultra')
  done(fake)
})

test('a codex:* spawn starts the Codex turn with the exact prompt, keyed by the agentId', { timeoutMs: 20_000 }, async ($, on) => {
  const fake = fakeBridge(on, {}, { [CODEX_DEFAULT]: '', [NODE_DEFAULT]: '' })
  await start($, fake)
  expect(fake.argv[0]).toBe(NODE_DEFAULT)
  expect(fake.argv[1]).toMatch(/scripts\/bridge\.mjs$/)
  expect(fake.argv[2]).toBe(CODEX_DEFAULT)

  const prompt = 'Write unit tests for calc.js\n\n  keep the indentation\n'
  const agent = await spawn($, fake, prompt, { description: 'Write calc tests', name: 'calc_tests' })
  expect(fake.spawned[0]).toMatchObject({ subagentType: 'codex:luna', prompt, background: true })
  expect(agent).toMatchObject({ id: 'a1', name: 'calc_tests', description: 'Write calc tests', model: 'gpt-6-luna', effort: 'max', status: 'running', currentTurnId: 'turn-1', cwd: '/work/app' })
  expect(fake.rpcs.map(rpc => rpc.method)).toEqual(['model/list', 'thread/start', 'thread/name/set', 'turn/start'])
  expect(fake.rpcs[1]?.params).toMatchObject({ model: 'gpt-6-luna', cwd: '/work/app', sandbox: 'workspace-write', approvalPolicy: 'on-request', approvalsReviewer: 'auto_review', ephemeral: false })
  // The job can message the session: scripts/codex-msg as an MCP server, named with the bridge's socket and the job's key.
  const msgKey = String(agent.msgKey)
  expect(msgKey).toMatch(/^[0-9a-f]{32}$/)
  const started = fake.rpcs[1]?.params as { config: { mcp_servers: Record<string, { command: string; args: string[] }> }; developerInstructions: string }
  expect(started.config.mcp_servers.claude_agents?.command).toBe(NODE_DEFAULT)
  expect(started.config.mcp_servers.claude_agents?.args).toEqual([expect.stringMatching(/\/scripts\/codex-msg$/), '/tmp/cxb-test/s', msgKey])
  expect(started.developerInstructions).toContain('call the message_agent tool of the claude_agents MCP server')
  expect(fake.rpcs[2]?.params).toEqual({ threadId: 'th-1', name: 'calc_tests' })
  expect(fake.rpcs[3]?.params).toMatchObject({ threadId: 'th-1', effort: 'max', input: [{ type: 'text', text: prompt, text_elements: [] }] })

  // The cwd the Agent call set wins, and the job is called what the call named it.
  await spawn($, fake, 'x', { cwd: '/elsewhere', name: 'other' })
  expect((await agentsOf(fake)).a2).toMatchObject({ name: 'other', description: 'Sleep a while', cwd: '/elsewhere' })

  push(fake, note('turn/started', { threadId: 'th-1', turn: { id: 'turn-1' } }))
  push(fake, note('item/started', { threadId: 'th-1', item: { type: 'commandExecution', command: "/bin/zsh -lc 'sleep 20'" } }))
  await until(fake, async () => fake.disk.a1?.activity === '$ sleep 20', 'activity')
  push(fake, note('item/completed', { threadId: 'th-1', item: { type: 'commandExecution', command: "/bin/zsh -lc 'sleep 20'", exitCode: 0, status: 'completed' } }))
  push(fake, note('item/completed', { threadId: 'th-1', item: { type: 'agentMessage', text: 'DONE', phase: 'final_answer' } }))
  push(fake, note('thread/tokenUsage/updated', { threadId: 'th-1', tokenUsage: { total: { totalTokens: 1234 } } }))
  await until(fake, async () => fake.disk.a1?.tokens === 1234, 'tokens')
  expect(fake.disk.a1?.digest).toEqual(['$ sleep 20 -> exit 0', 'answer: DONE'])
  done(fake)
})

test('header lines set effort, sandbox and approvals and are stripped; a bad one refuses the spawn', { timeoutMs: 20_000 }, async ($, on) => {
  const fake = fakeBridge(on)
  await start($, fake)
  await spawn($, fake, 'effort: low\nSandbox: read-only\napprovals: ask\n\nDo X\nthen Y')
  expect(fake.rpcs.find(rpc => rpc.method === 'thread/start')?.params).toMatchObject({ sandbox: 'read-only', approvalPolicy: 'on-request', approvalsReviewer: 'user' })
  expect(fake.rpcs.find(rpc => rpc.method === 'turn/start')?.params).toMatchObject({ effort: 'low', sandboxPolicy: { type: 'readOnly' }, input: [{ text: 'Do X\nthen Y' }] })

  // yolo only when the prompt says so: no sandbox and no approvals.
  fake.rpcs = []
  await spawn($, fake, 'approvals: yolo\nx')
  expect(fake.rpcs.find(rpc => rpc.method === 'thread/start')?.params).toMatchObject({ sandbox: 'danger-full-access', approvalPolicy: 'never' })
  expect(fake.rpcs.find(rpc => rpc.method === 'turn/start')?.params).toMatchObject({ sandboxPolicy: { type: 'dangerFullAccess' }, approvalPolicy: 'never' })

  // Refused before any subagent starts.
  const before = fake.spawned.length
  for (const [prompt, reason] of [
    ['effort: ultra\nx', 'does not take effort "ultra"'],
    ['approvals: yolo\nsandbox: read-only\nx', 'contradicts'],
    ['sandbox: everything\nx', 'sandbox must be one of'],
    ['effort: low\neffort: high\nx', 'sets effort twice'],
    ['effort: low\n\n', 'prompt is empty'],
  ] as const) {
    const refused = await $.agent.spawn(spawnInput(prompt))
    expect(refused.deny).toContain(reason)
  }
  expect(fake.spawned).toHaveLength(before)

  // Any other agent type passes untouched.
  const other = await $.agent.spawn(spawnInput('effort: low\nhi', { subagentType: 'general-purpose' }))
  expect(other.agentId).toBeDefined()
  expect(fake.spawned.at(-1)).toMatchObject({ subagentType: 'general-purpose', prompt: 'effort: low\nhi' })
  done(fake)
})

test('parseHeader reads only the leading key lines and keeps the rest as given', () => {
  expect(parseHeader('plain\neffort: low')).toEqual({ body: 'plain\neffort: low' })
  expect(parseHeader('  effort:  HIGH \n\n\n  indented body\n')).toEqual({ effort: 'high', body: '  indented body\n' })
  expect(parseHeader('approvals: never\nsandbox: workspace-write\nbody')).toEqual({ approvals: 'never', sandbox: 'workspace-write', body: 'body' })
  expect(() => parseHeader('sandbox: a\nsandbox: b\nx')).toThrow('twice')
  expect(parseHeader('Tier: Priority\neffort: low\nbody')).toEqual({ tier: 'priority', effort: 'low', body: 'body' })
})

const hasTier = (rpc: Rpc | undefined) => rpc !== undefined && 'serviceTier' in rpc.params

test('tier: sent as serviceTier on thread/start and every thread/resume, never on turn/start; absent when none is asked for', { timeoutMs: 20_000 }, async ($, on) => {
  const fake = fakeBridge(on)
  await start($, fake)
  // No tier: no serviceTier anywhere, and the job lines show none.
  await spawn($, fake, 'x', { name: 'plain' })
  expect(hasTier(fake.rpcs.find(rpc => rpc.method === 'thread/start'))).toBe(false)
  expect(hasTier(fake.rpcs.find(rpc => rpc.method === 'turn/start'))).toBe(false)
  expect((await agentsOf(fake)).a1?.serviceTier).toBeUndefined()

  await spawn($, fake, 'tier: Priority\nsandbox: read-only\n\ny', { name: 'fast' })
  const starts = fake.rpcs.filter(rpc => rpc.method === 'thread/start')
  expect(starts[1]?.params).toMatchObject({ serviceTier: 'priority', sandbox: 'read-only' })
  expect(fake.rpcs.filter(rpc => rpc.method === 'turn/start')[1]?.params).toMatchObject({ input: [{ text: 'y' }] })
  expect(hasTier(fake.rpcs.filter(rpc => rpc.method === 'turn/start')[1])).toBe(false)
  expect((await agentsOf(fake)).a2).toMatchObject({ serviceTier: 'priority' })
  const listed = String((await $.tool.call({ tool: 'mcp__codex__codex_list' } as never)).result)
  expect(listed).toContain('a2 fast [gpt-6-luna/max, read-only, approvals auto, tier priority] running')
  expect(listed).toContain('a1 plain [gpt-6-luna/max, workspace-write, approvals auto] running')
  expect(String((await $.tool.call({ tool: 'mcp__codex__codex_result', id: 'fast' } as never)).result)).toContain(', tier priority]')
  expect(String((await $.tool.call({ tool: 'mcp__codex__codex_result', id: 'plain' } as never)).result)).not.toContain('tier')

  // Each ended turn releases its thread: the next one resumes it, the tier from the job's record.
  for (const [thread, agentId] of [['th-1', 'a1'], ['th-2', 'a2']] as const) {
    push(fake, note('turn/completed', { threadId: thread, turn: { id: `turn-${agentId.slice(1)}`, status: 'completed', items: [] } }))
    await until(fake, async () => releases(fake).some(one => one.threadId === thread), `${thread} released`)
  }
  let before = fake.rpcs.length
  expect(await send($, 'fast', 'next')).toEqual({ isDelivered: true })
  expect(fake.rpcs.slice(before).map(rpc => rpc.method)).toEqual(['thread/resume', 'turn/start'])
  expect(fake.rpcs[before]?.params).toMatchObject({ threadId: 'th-2', serviceTier: 'priority' })
  expect(hasTier(fake.rpcs[before + 1])).toBe(false)
  before = fake.rpcs.length
  expect(await send($, 'plain', 'next')).toEqual({ isDelivered: true })
  expect(fake.rpcs.slice(before).map(rpc => rpc.method)).toEqual(['thread/resume', 'turn/start'])
  expect(hasTier(fake.rpcs[before])).toBe(false)
  done(fake)
})

test('tier: one the model does not list refuses the spawn before any thread starts; default, standard speed, fits every model', { timeoutMs: 20_000 }, async ($, on) => {
  const fake = fakeBridge(on)
  fake.models.push(['gpt-5.6-terra', EFFORTS])
  await start($, fake)
  for (const [prompt, type, reason] of [
    ['tier: ultrafast\nx', 'codex:luna', 'Model gpt-6-luna does not take service tier "ultrafast". Its tiers: default, priority.'],
    ['tier: flex\nx', 'codex:sol', 'Model gpt-6.1-sol does not take service tier "flex". Its tiers: default, priority, ultrafast.'],
    ['tier: priority\nx', 'codex:terra', 'Model gpt-5.6-terra does not take service tier "priority". Its tiers: default.'],
    ['tier: priority\ntier: priority\nx', 'codex:luna', 'sets tier twice'],
  ] as const) {
    const refused = await $.agent.spawn(spawnInput(prompt, { subagentType: type }))
    expect(refused.deny).toContain(reason)
  }
  expect(fake.spawned).toEqual([])
  expect(fake.rpcs.filter(rpc => rpc.method === 'thread/start')).toEqual([])
  // The sol model lists ultrafast.
  await spawn($, fake, 'tier: ultrafast\nx', { subagentType: 'codex:sol' })
  expect(fake.rpcs.find(rpc => rpc.method === 'thread/start')?.params).toMatchObject({ model: 'gpt-6.1-sol', serviceTier: 'ultrafast' })
  // default is not in model/list, and the terra model lists no tiers at all.
  await spawn($, fake, 'tier: Default\nx', { subagentType: 'codex:terra' })
  expect(fake.rpcs.filter(rpc => rpc.method === 'thread/start')[1]?.params).toMatchObject({ model: 'gpt-5.6-terra', serviceTier: 'default' })
  done(fake)
})

test('tier: a project .claude/codex.json sets it and a header line beats it', { timeoutMs: 20_000 }, async ($, on) => {
  const fake = fakeBridge(on, {}, { '/work/.claude/codex.json': JSON.stringify({ tier: 'priority' }) })
  await start($, fake)
  expect(String(fake.registeredAgents[0]?.description)).toContain('"tier: default|<id>" (default: standard speed;')
  await spawn($, fake, 'x')
  await spawn($, fake, 'tier: ultrafast\ny', { subagentType: 'codex:sol' })
  expect(fake.rpcs.filter(rpc => rpc.method === 'thread/start').map(rpc => rpc.params.serviceTier)).toEqual(['priority', 'ultrafast'])
  // A project tier the model does not list refuses like a header one.
  fake.files['/work/.claude/codex.json'] = JSON.stringify({ tier: 'ultrafast' })
  expect((await $.agent.spawn(spawnInput('z'))).deny).toContain('does not take service tier "ultrafast"')
  // A header default beats it: standard speed.
  await spawn($, fake, 'tier: default\nz')
  expect(fake.rpcs.filter(rpc => rpc.method === 'thread/start')[2]?.params).toMatchObject({ model: 'gpt-6-luna', serviceTier: 'default' })
  expect(parseProjectConfig('{"tier": "priority", "effort": "low"}', 'c.json')).toEqual({ tier: 'priority', effort: 'low' })
  expect(() => parseProjectConfig('{"tier": ""}', 'c.json')).toThrow('"tier" must be a non-empty string')
  done(fake)
})

test('parseHeader accepts CRLF and mixed line endings without changing the body', () => {
  expect(parseHeader('effort: low\r\nsandbox: read-only\r\n\r\n  body\r\nnext')).toEqual({ effort: 'low', sandbox: 'read-only', body: '  body\r\nnext' })
  const body = '  indented body\r\n\r\nnext\n\tlast\r\n'
  expect(parseHeader(`approvals: never\nsandbox: read-only\r\n \t\r\n\n${body}`)).toEqual({ approvals: 'never', sandbox: 'read-only', body })
  expect(parseHeader(body)).toEqual({ body })
})

test('the wrapper loop: codex_await while Codex runs, then the Codex final message verbatim, with no Claude model', { timeoutMs: 20_000 }, async ($, on) => {
  const fake = fakeBridge(on)
  await start($, fake)
  await spawn($, fake)

  const first = await step($, 'a1')
  expect(first.chunks.map(chunk => chunk.kind)).toEqual(['tool', 'input', 'stop'])
  expect(first.chunks[0]).toMatchObject({ kind: 'tool', name: 'mcp__codex__codex_await' })
  expect(first.result).toMatchObject({ toolUses: [{ name: 'mcp__codex__codex_await', input: {} }], stopReason: 'tool_use' })

  const final = 'Line one\n\n  exact *markdown*, kept as is\n'
  fake.waitQueue = [{ status: 'timeout' }, { status: 'timeout' }, completed('turn-1', final)]
  const awaited = await awaitCall($, 'a1')
  expect(awaited.result).toBe(final)
  // Three slices, then the read of any message sent as the turn ended.
  expect(fake.waits.map(wait => wait.timeoutMs)).toEqual([20_000, 20_000, 20_000, 1])
  expect((await agentsOf(fake)).a1).toMatchObject({ status: 'idle', lastMessage: final })

  // The report goes back through SubagentHandback, verbatim.
  const last = await step($, 'a1', 1)
  expect(last.chunks[0]).toMatchObject({ kind: 'tool', name: 'SubagentHandback' })
  expect(inputOf(last.chunks)).toEqual({ message: final })
  expect(last.result).toMatchObject({ toolUses: [{ name: 'SubagentHandback', input: { message: final } }], stopReason: 'tool_use' })
  // Where the engine offers no SubagentHandback, the failed call is followed by the final text.
  fake.messages.a1 = [{ role: 'assistant', text: '', toolUses: [{ tool_use_id: 'h1', tool: 'SubagentHandback', input: {}, isError: true }] }]
  const plain = await step($, 'a1', 2)
  expect(plain.chunks.filter(chunk => chunk.kind === 'text').map(chunk => (chunk as { text: string }).text).join('')).toBe(final)
  expect(plain.result).toMatchObject({ answer: final, toolUses: [], stopReason: 'end_turn' })
  expect(fake.modelSteps).toBe(0)

  // Another subagent's requests go to its model.
  fake.agentList.push({ id: 'other', type: 'general-purpose' })
  const foreign = await step($, 'other')
  expect(foreign.result.answer).toBe('from Claude')
  expect(fake.modelSteps).toBe(1)
  done(fake)
})

/** A report of `lines` lines, long enough to pass the teammate limit from about 90 lines. */
const longReport = (lines: number, line = (i: number) => `- finding ${i}: something at file.ts:${i}`) => Array.from({ length: lines }, (_, i) => line(i)).join('\n')
const shownHead = (text: string) => text.slice(0, text.indexOf('\n\n[First '))
/** What Claude Code's idle notification keeps whole: within its result cap, and its JSON within the frame. */
const fitsIdle = (text: string) => text.length <= TEAMMATE_REPORT_LIMIT && JSON.stringify(text).length - 2 <= TEAMMATE_REPORT_JSON_LIMIT

/** Spawns a1, makes it a teammate when asked, and ends its Codex turn with `final`. */
async function endedWrapper($: Engine, on: On, final: string, { teammate }: { teammate: boolean }) {
  const fake = fakeBridge(on)
  await start($, fake)
  await spawn($, fake)
  const listed = fake.agentList.find(agent => agent.id === 'a1')
  if (teammate && listed) listed.teammateId = 'review@team'
  await step($, 'a1')
  fake.waitQueue = [completed('turn-1', final)]
  await awaitCall($, 'a1')
  return fake
}

test('a teammate wrapper ends with its final text at once: a long report as its first lines and where the rest is', { timeoutMs: 20_000 }, async ($, on) => {
  const final = longReport(200)
  const fake = await endedWrapper($, on, final, { teammate: true })
  const last = await step($, 'a1', 1)
  // No SubagentHandback attempt: teammates are never offered it, and the attempt cost a step.
  expect(last.chunks.some(chunk => chunk.kind === 'tool')).toBe(false)
  expect(last.result).toMatchObject({ toolUses: [], stopReason: 'end_turn' })
  const text = last.result.answer
  expect(fitsIdle(text)).toBe(true)
  const head = shownHead(text)
  expect(head.length).toBeGreaterThan(TEAMMATE_REPORT_LIMIT / 2)
  expect(final.startsWith(`${head}\n`)).toBe(true)
  expect(text).toContain(`codex_result a1 reads the whole report`)
  expect(fake.modelSteps).toBe(0)
  // The agent list told: the job saves it, so a later step whose list read fails still knows.
  expect((await agentsOf(fake)).a1?.teammate).toBe(true)
  done(fake)
})

test('a teammate wrapper sends a report that fits whole and verbatim', { timeoutMs: 20_000 }, async ($, on) => {
  const final = 'Line one\n\n  exact *markdown*, kept as is\n'
  const fake = await endedWrapper($, on, final, { teammate: true })
  const last = await step($, 'a1', 1)
  expect(last.result).toMatchObject({ answer: final, toolUses: [], stopReason: 'end_turn' })
  done(fake)
})

test('a subagent that is not a teammate still hands back a long report whole, by SubagentHandback or final text', { timeoutMs: 20_000 }, async ($, on) => {
  const final = longReport(400)
  const fake = await endedWrapper($, on, final, { teammate: false })
  const handBack = await step($, 'a1', 1)
  expect(handBack.result).toMatchObject({ toolUses: [{ name: 'SubagentHandback', input: { message: final } }], stopReason: 'tool_use' })
  fake.messages.a1 = [{ role: 'assistant', text: '', toolUses: [{ tool_use_id: 'h1', tool: 'SubagentHandback', input: {}, isError: true }] }]
  const plain = await step($, 'a1', 2)
  expect(plain.result).toMatchObject({ answer: final, toolUses: [], stopReason: 'end_turn' })
  done(fake)
})

test('a teammate whose roster read failed once still sends its report, not "no new turn"', { timeoutMs: 20_000 }, async ($, on) => {
  const final = 'the report'
  const fake = await endedWrapper($, on, final, { teammate: true })
  // The step's second agent list (the teammate check) fails: the wrapper tries a hand-back, which is refused.
  fake.listFailsAt = 2
  const tried = await step($, 'a1', 1)
  expect(tried.result).toMatchObject({ toolUses: [{ name: 'SubagentHandback', input: { message: final } }] })
  fake.messages.a1 = [{ role: 'assistant', text: '', toolUses: [{ tool_use_id: 'h1', tool: 'SubagentHandback', input: {}, isError: true }] }]
  const recovered = await step($, 'a1', 2)
  expect(recovered.result).toMatchObject({ answer: final, toolUses: [], stopReason: 'end_turn' })
  done(fake)
})

test('a resumed teammate that ran no new Codex turn says so rather than send the last report again', { timeoutMs: 20_000 }, async ($, on) => {
  const fake = await endedWrapper($, on, 'the report', { teammate: true })
  expect((await step($, 'a1', 1)).result.answer).toBe('the report')
  const again = await step($, 'a1', 0, 't-a1-resumed')
  expect(again.result.answer).toContain('No new Codex turn ran')
  expect(again.result.toolUses).toEqual([])
  done(fake)
})

test('a teammate stepped again in the same turn (a blocking SubagentStop hook) sends its report again, not "no new turn"', { timeoutMs: 20_000 }, async ($, on) => {
  const final = longReport(200)
  const fake = await endedWrapper($, on, final, { teammate: true })
  const first = await step($, 'a1', 1)
  const second = await step($, 'a1', 2)
  expect(second.result).toMatchObject({ answer: first.result.answer, toolUses: [], stopReason: 'end_turn' })
  expect(second.result.answer).toContain('codex_result')
  done(fake)
})

test("a teammate stepped again in the same turn after another Codex turn ended sends that turn's report, not the earlier one", { timeoutMs: 20_000 }, async ($, on) => {
  const fake = await endedWrapper($, on, 'REPORT 1', { teammate: true })
  expect((await step($, 'a1', 1)).result.answer).toBe('REPORT 1')
  // A message starts another Codex turn while the engine keeps the wrapper's turn open (a blocking SubagentStop hook).
  expect(await $.agent.spawn(spawnInput('carry on', { resume: { agentId: 'a1' } }))).toMatchObject({ agentId: 'a1' })
  expect((await step($, 'a1', 2)).chunks[0]).toMatchObject({ kind: 'tool', name: 'mcp__codex__codex_await' })
  fake.waitQueue = [completed('turn-2', 'REPORT 2')]
  await awaitCall($, 'a1')
  expect((await step($, 'a1', 3)).result).toMatchObject({ answer: 'REPORT 2', toolUses: [], stopReason: 'end_turn' })
  done(fake)
})

test('a job spawned as a teammate reports as one when the agent list cannot tell', { timeoutMs: 20_000 }, async ($, on) => {
  const fake = fakeBridge(on)
  await start($, fake)
  const job = await spawn($, fake, 'sleep 20', { isTeammate: true })
  expect(job).toMatchObject({ teammate: true })
  await step($, 'a1')
  fake.waitQueue = [completed('turn-1', longReport(200))]
  await awaitCall($, 'a1')
  // The agent list shows no teammateId for it: no hand-back attempt all the same, and the report is cut with the pointer.
  expect(fake.agentList.find(agent => agent.id === 'a1')?.teammateId).toBeUndefined()
  const last = await step($, 'a1', 1)
  expect(last.result).toMatchObject({ toolUses: [], stopReason: 'end_turn' })
  expect(last.result.answer).toContain('codex_result a1 reads the whole report')
  done(fake)
})

/** A Codex teammate's idle notification, its result as given. */
const idleFrame = (from: string, result: string) =>
  JSON.stringify({ type: 'idle_notification', from, timestamp: '2026-12-04T00:00:00.000Z', idleReason: 'available', result })

const CUT = '[result truncated — ask the agent for the rest via SendMessage]'

test("a Codex teammate's report that Claude Code cut anyway passes on unchanged, with one debug line and nothing shown", { timeoutMs: 20_000 }, async ($, on) => {
  const final = longReport(200)
  const fake = await endedWrapper($, on, final, { teammate: true })
  const sent = (await step($, 'a1', 1)).result.answer
  const name = (await agentsOf(fake)).a1?.name as string
  const origin = { kind: 'peer' as const, teammate: name, isVerified: true }
  // As a Claude Code with lower limits would deliver it: the wrapper's text cut, the engine's note after it.
  const cut = idleFrame(name, `${sent.slice(0, 2_000)}\n${CUT}`)
  expect(await $.session.receive({ origin, text: cut })).toEqual({ text: cut })
  await $.session.receive({ origin, text: idleFrame(name, `${sent.slice(0, 1_000)}\n[result truncated]`) })
  expect(fake.debugLogs.filter(line => line.includes('teammate limits have likely changed'))).toHaveLength(1)
  expect(fake.logs.some(line => line.includes('teammate limits'))).toBe(false)
  expect(fake.shown).toEqual([])
  done(fake)
})

test("no debug line for a report that is the text sent, ends with a quoted note, or comes from another teammate", { timeoutMs: 20_000 }, async ($, on) => {
  // A whole report whose own last line is the engine's note.
  const final = `The engine appends this when it cuts:\n${CUT}`
  const fake = await endedWrapper($, on, final, { teammate: true })
  expect((await step($, 'a1', 1)).result.answer).toBe(final)
  const name = (await agentsOf(fake)).a1?.name as string
  const origin = { kind: 'peer' as const, teammate: name, isVerified: true }
  // A delayed notification of another report, cut: what is left of it is no part of the text sent.
  for (const text of [idleFrame(name, final), idleFrame(name, `It quotes ${CUT} mid-text.`), `It ends with\n${CUT}`, idleFrame(name, `An older report\n${CUT}`)]) {
    expect(await $.session.receive({ origin, text })).toEqual({ text })
  }
  const other = { kind: 'peer' as const, teammate: 'researcher', isVerified: true }
  expect(await $.session.receive({ origin: other, text: idleFrame('researcher', `x\n${CUT}`) })).toEqual({ text: idleFrame('researcher', `x\n${CUT}`) })
  // A Claude teammate that took the Codex job's name is not the job.
  fake.agentList = [{ id: 'c1', type: 'general-purpose', name, teammateId: `${name}@team` }]
  await $.session.receive({ origin, text: idleFrame(name, `x\n${CUT}`) })
  // An agent list that cannot be read matches no job.
  fake.agentList = []
  fake.listError = 'agent list unavailable'
  await $.session.receive({ origin, text: idleFrame(name, `x\n${CUT}`) })
  expect(fake.debugLogs.some(line => line.includes('teammate limits'))).toBe(false)
  done(fake)
})

test("a Codex teammate's report Claude Code left out of the results it delivered together points to codex_result", { timeoutMs: 20_000 }, async ($, on) => {
  const fake = await endedWrapper($, on, 'the report', { teammate: true })
  const name = (await agentsOf(fake)).a1?.name as string
  // As Claude Code 2.1.337 delivers it (seen live): a header line, then each teammate's message.
  const drained = "[result truncated — this drain's results exceeded 16000 characters; ask the agent for it via SendMessage]"
  const block = (from: string, result: string) => `<teammate-message teammate_id="${from}" color="orange">\n${idleFrame(from, result)}\n</teammate-message>`
  const row = (blocks: string[]) => ({ uuid: 'drain', door: 'note' as const, origin: { kind: 'engine' as const },
    message: { type: 'user' as const, role: 'user' as const, content: [{ type: 'text' as const, text: `Another Claude session sent a message:\n${blocks.join('\n\n')}` }] } })
  const textOf = async (blocks: string[]) => (await $.session.append(row(blocks))).message?.content[0]?.text as string
  const others = [
    block('researcher', drained),
    block(name, `Quoting ${drained} mid-report.`),
    block(name, `first lines\n${CUT}`),
  ]
  const text = await textOf([block(name, drained), ...others])
  expect(text).toBe(`Another Claude session sent a message:\n${[block(name, drainedPointer('a1')), ...others].join('\n\n')}`)
  expect(drainedPointer('a1')).toContain('codex_result a1 reads the whole report')
  expect(fake.debugLogs.filter(line => line.includes('its note points to codex_result'))).toHaveLength(1)
  // Rows with no Codex teammate's left-out report, and one from elsewhere than the engine, are kept as they are.
  expect(await textOf(others)).toBe(`Another Claude session sent a message:\n${others.join('\n\n')}`)
  const quoted = row([block(name, drained)])
  expect((await $.session.append({ ...quoted, origin: { kind: 'peer' as const } } as never)).message?.content[0]?.text).toBe(quoted.message.content[0]?.text)
  // Before the wrapper sent anything (or after a reload), a bare "[result truncated]" may be the report's own end: kept.
  expect(await textOf([block(name, 'the rep[result truncated]')])).toBe(`Another Claude session sent a message:\n${block(name, 'the rep[result truncated]')}`)
  // Once it sent its report, the note for a teammate that failed and the bare one are repointed too, what was kept before them kept.
  expect((await step($, 'a1', 1)).result.answer).toBe('the report')
  const failed = "[result truncated — this drain's results exceeded 16000 characters]"
  expect(await textOf([block(name, failed)])).toBe(`Another Claude session sent a message:\n${block(name, drainedPointer('a1'))}`)
  expect(await textOf([block(name, 'the rep[result truncated]')])).toBe(`Another Claude session sent a message:\n${block(name, `the rep${drainedPointer('a1', false)}`)}`)
  expect(drainedPointer('a1', false)).toContain('left out the rest of this report')
  // Another agent listed under the name first: the teammate entry (its id is name@team) is the one that sent it.
  fake.agentList = [{ id: 'c2', type: 'general-purpose', name }, ...fake.agentList.map(agent => agent.id === 'a1' ? { ...agent, teammateId: `${name}@team` } : agent)]
  expect(await textOf([block(name, drained)])).toBe(`Another Claude session sent a message:\n${block(name, drainedPointer('a1'))}`)
  // A Claude teammate that took the Codex job's name keeps Claude Code's note.
  fake.agentList = [{ id: 'c1', type: 'general-purpose', name, teammateId: `${name}@team` }]
  expect(await textOf([block(name, drained)])).toBe(`Another Claude session sent a message:\n${block(name, drained)}`)
  done(fake)
})

test("a Codex teammate's report that is the drain note itself is delivered as it is", { timeoutMs: 20_000 }, async ($, on) => {
  const drained = "[result truncated — this drain's results exceeded 16000 characters; ask the agent for it via SendMessage]"
  const fake = await endedWrapper($, on, drained, { teammate: true })
  expect((await step($, 'a1', 1)).result.answer).toBe(drained)
  const name = (await agentsOf(fake)).a1?.name as string
  const text = `Another Claude session sent a message:\n<teammate-message teammate_id="${name}" color="orange">\n${idleFrame(name, drained)}\n</teammate-message>`
  const kept = await $.session.append({ uuid: 'whole', door: 'note', origin: { kind: 'engine' },
    message: { type: 'user', role: 'user', content: [{ type: 'text', text }] } })
  expect(kept.message?.content[0]?.text).toBe(text)
  expect(fake.debugLogs.some(line => line.includes('its note points to codex_result'))).toBe(false)
  done(fake)
})

test('teammateAnswer: whole when it fits, else a line-ended head under the result cap and the JSON frame, with the pointer', () => {
  expect(IDLE_NOTIFICATION_LIMITS).toEqual({ result: 4_000, frame: 6_608 })
  expect(teammateAnswer('short', 'x')).toBe('short')
  const exact = 'a'.repeat(TEAMMATE_REPORT_LIMIT)
  expect(teammateAnswer(exact, 'x')).toBe(exact)
  const cases = {
    lines: longReport(900, i => `line ${i}`),
    // Quotes and backslashes double in JSON: the frame, not the result cap, bounds these.
    escapes: longReport(300, i => `"path\\to\\file${i}" \\ "quoted"`),
    oneLine: 'word '.repeat(2_000),
    controls: '\u0001'.repeat(5_000),
    // Either parity of surrogate pairs against the cut.
    emoji: '\u{1F600}'.repeat(TEAMMATE_REPORT_LIMIT),
    emojiShifted: `a${'\u{1F600}'.repeat(TEAMMATE_REPORT_LIMIT)}`,
  }
  for (const [label, report] of Object.entries(cases)) {
    const cut = teammateAnswer(report, 'review-73-certmirror')
    const head = shownHead(cut)
    expect({ label, fits: fitsIdle(cut) }).toEqual({ label, fits: true })
    expect({ label, prefix: report.startsWith(head) }).toEqual({ label, prefix: true })
    expect({ label, shown: head.length > 0 }).toEqual({ label, shown: true })
    expect({ label, loneSurrogate: /[\uD800-\uDBFF]$/.test(head) }).toEqual({ label, loneSurrogate: false })
    expect(cut).toContain(`[First ${head.length} of ${report.length} characters`)
    expect(cut.endsWith('codex_result review-73-certmirror reads the whole report until the agent runs again.]')).toBe(true)
  }
  // Ends on a line break when one is near.
  expect(cases.lines.startsWith(`${shownHead(teammateAnswer(cases.lines, 'x'))}\n`)).toBe(true)
})

test('an unreadable Workflow transcript permits one hand-back attempt then final text', { timeoutMs: 20_000 }, async ($, on) => {
  const fake = fakeBridge(on)
  try {
    await start($, fake)
    await spawn($, fake, 'Count entries', { name: undefined, subagentType: 'codex:sol', description: 'sol:plain', background: false })
    fake.messagesDeny = 'No readable conversation for workflow agent a1'
    fake.waitQueue = [completed('turn-1', '24 entries; model=GPT-6')]
    await awaitCall($, 'a1')
    expect(await finalOf($, 'a1', 1)).toBe('24 entries; model=GPT-6')
    expect((await step($, 'a1', 2)).result).toMatchObject({ stopReason: 'end_turn', answer: '24 entries; model=GPT-6' })
  } finally { done(fake) }
})

test('Workflow schema wrappers call StructuredOutput with the Codex JSON object', { timeoutMs: 20_000 }, async ($, on) => {
  const fake = fakeBridge(on)
  try {
    await start($, fake)
    await spawn($, fake, 'Reply as JSON', { name: undefined, subagentType: 'codex:sol', description: 'sol:schema', background: false })
    fake.messagesDeny = 'No readable conversation for workflow agent a1'
    fake.tools = ['StructuredOutput', 'SubagentHandback']
    fake.waitAnswer = completed('turn-1', '{"count":24,"model":"GPT-6"}')
    await awaitCall($, 'a1')
    const result = await step($, 'a1', 1)
    expect(result.result).toMatchObject({ toolUses: [{ name: 'StructuredOutput', input: { count: 24, model: 'GPT-6' } }], stopReason: 'tool_use' })
    expect(fake.modelSteps).toBe(0)
  } finally { done(fake) }
})

test('Workflow enforcement completes JSON when StructuredOutput is absent from tool.list and the transcript is unreadable', { timeoutMs: 20_000 }, async ($, on) => {
  const fake = fakeBridge(on)
  try {
    await start($, fake)
    await spawn($, fake, 'Reply as JSON', { name: undefined, subagentType: 'codex:sol', workflow: { runId: 'wf_schema', agentIndex: 1 } })
    fake.messagesDeny = 'No readable conversation for workflow agent a1'
    fake.tools = []
    const final = '{"answer":"24 entries; model=GPT-6","files":24}'
    fake.waitAnswer = completed('turn-1', final)
    await awaitCall($, 'a1')
    // One hand-back attempt (tool.list never shows SubagentHandback), then the final text.
    expect(await finalOf($, 'a1', 1)).toBe(final)
    expect((await step($, 'a1', 2)).result).toMatchObject({ answer: final, stopReason: 'end_turn' })
    // Engine 2.1.319 requiresStructuredOutput injects this meta user row, then steps again.
    const nudge = {
      uuid: 'enforce-schema', agentId: 'a1', door: 'note' as const, origin: { kind: 'engine' as const },
      message: { type: 'user' as const, role: 'user' as const, isMeta: true as const,
        content: [{ type: 'text' as const, text: '[structured-output-enforce] You MUST call the StructuredOutput tool to complete this request. Call this tool now.' }] },
    }
    // Quoted user text and another agent's enforcement must not affect this wrapper.
    await $.session.append({ ...nudge, message: { ...nudge.message, isMeta: undefined } })
    await $.session.append({ ...nudge, agentId: 'other' })
    expect((await step($, 'a1', 3)).result.stopReason).toBe('end_turn')
    await $.session.append(nudge)
    const result = await step($, 'a1', 4)
    expect(result.result).toMatchObject({ toolUses: [{ name: 'StructuredOutput', input: { answer: '24 entries; model=GPT-6', files: 24 } }], stopReason: 'tool_use' })
    // A rejected structured call remains bounded; a later turn is not a schema run.
    expect((await step($, 'a1', 5)).result.answer).toContain('could not complete StructuredOutput')
    await $.turn.complete({ turnId: 't-a1', agentId: 'a1', answer: final, durationMs: 1, isAborted: false, reason: 'answer' })
    expect((await step($, 'a1', 6)).result).toMatchObject({ answer: final, stopReason: 'end_turn' })
    expect(fake.modelSteps).toBe(0)
  } finally { done(fake) }
})

test('Workflow non-object replies repair on the same Codex thread before submitting JSON', { timeoutMs: 20_000 }, async ($, on) => {
  const fake = fakeBridge(on)
  try {
    await start($, fake)
    await spawn($, fake)
    fake.tools = ['StructuredOutput']
    fake.messagesDeny = 'unreadable Workflow transcript'
    fake.waitQueue = [completed('turn-1', 'not JSON')]
    await awaitCall($, 'a1')
    expect((await step($, 'a1', 1)).chunks[0]).toMatchObject({ kind: 'tool', name: 'mcp__codex__codex_await' })
    expect(fake.rpcs.filter(rpc => rpc.method === 'turn/start').at(-1)?.params).toMatchObject({
      threadId: 'th-1', input: [{ text: 'Your reply could not be submitted as the required structured output: it was not a JSON object. Reply again with ONLY the corrected JSON object, no prose.' }],
    })
    fake.waitQueue = [completed('turn-2', '{"count":24}')]
    await awaitCall($, 'a1')
    expect((await step($, 'a1', 2)).result).toMatchObject({ toolUses: [{ name: 'StructuredOutput', input: { count: 24 } }] })
    expect(fake.rpcs.filter(rpc => rpc.method === 'thread/start')).toHaveLength(1)
    expect(fake.modelSteps).toBe(0)
  } finally { done(fake) }
})

test('a rejected StructuredOutput call is corrected and resubmitted', { timeoutMs: 20_000 }, async ($, on) => {
  const fake = fakeBridge(on)
  try {
    await start($, fake)
    await spawn($, fake)
    fake.tools = ['StructuredOutput']
    fake.waitQueue = [completed('turn-1', '{"count":"24"}')]
    await awaitCall($, 'a1')
    const call = await step($, 'a1', 1)
    await $.session.append({ uuid: 'schema-error', agentId: 'a1', door: 'tool-result', origin: { kind: 'tool', tool: 'StructuredOutput' },
      message: { type: 'user', content: [{ type: 'tool_result', tool_use_id: (call.chunks[0] as { id: string }).id,
        is_error: true, content: 'Schema validation failed: count must be a number' }] } })
    expect((await step($, 'a1', 2)).chunks[0]).toMatchObject({ kind: 'tool', name: 'mcp__codex__codex_await' })
    expect(fake.rpcs.filter(rpc => rpc.method === 'turn/start').at(-1)?.params).toMatchObject({
      threadId: 'th-1', input: [{ text: 'Your reply could not be submitted as the required structured output: Schema validation failed: count must be a number. Reply again with ONLY the corrected JSON object, no prose.' }],
    })
    fake.waitQueue = [completed('turn-2', '{"count":24}')]
    await awaitCall($, 'a1')
    expect((await step($, 'a1', 3)).result).toMatchObject({ toolUses: [{ name: 'StructuredOutput', input: { count: 24 } }] })
    expect(fake.modelSteps).toBe(0)
  } finally { done(fake) }
})

test('StructuredOutput errors repair with verbatim engine text and stop after two repairs', { timeoutMs: 20_000 }, async ($, on) => {
  const fake = fakeBridge(on)
  try {
    await start($, fake)
    await spawn($, fake)
    fake.tools = ['StructuredOutput']
    fake.messagesDeny = 'unreadable Workflow transcript'
    const error = 'Invalid input: count must be a number\nReceived "24"'
    for (let attempt = 0; attempt < 3; attempt += 1) {
      fake.waitQueue = [completed(`turn-${attempt + 1}`, JSON.stringify({ count: String(24 + attempt) }))]
      await awaitCall($, 'a1')
      const call = await step($, 'a1', attempt * 2 + 1)
      expect(call.result).toMatchObject({ toolUses: [{ name: 'StructuredOutput', input: { count: String(24 + attempt) } }] })
      const callId = (call.chunks[0] as { id: string }).id
      // A different call's failure must not trigger a repair.
      await $.session.append({ uuid: `unrelated-${attempt}`, agentId: 'a1', door: 'tool-result', origin: { kind: 'tool', tool: 'StructuredOutput' },
        message: { type: 'user', content: [{ type: 'tool_result', tool_use_id: 'other', is_error: true, content: 'unrelated' }] } })
      await $.session.append({ uuid: `rejected-${attempt}`, agentId: 'a1', door: 'tool-result', origin: { kind: 'tool', tool: 'StructuredOutput' },
        message: { type: 'user', content: [{ type: 'tool_result', tool_use_id: callId, is_error: true,
          content: attempt === 1 ? [{ type: 'text', text: error }] : error }] } })
      const next = await step($, 'a1', attempt * 2 + 2)
      if (attempt < 2) {
        expect(next.chunks[0]).toMatchObject({ kind: 'tool', name: 'mcp__codex__codex_await' })
        expect(fake.rpcs.filter(rpc => rpc.method === 'turn/start').at(-1)?.params).toMatchObject({
          threadId: 'th-1', input: [{ text: `Your reply could not be submitted as the required structured output: ${error}. Reply again with ONLY the corrected JSON object, no prose.` }],
        })
      } else {
        expect(next.result.stopReason).toBe('end_turn')
        expect(next.result.answer).toContain('could not complete StructuredOutput')
        expect(next.result.answer).toContain('{"count":"26"}')
        expect((await step($, 'a1', 9)).result.stopReason).toBe('end_turn')
      }
    }
    expect(fake.rpcs.filter(rpc => rpc.method === 'turn/start')).toHaveLength(3)
    expect(fake.modelSteps).toBe(0)
  } finally { done(fake) }
})

test('non-object repairs are bounded for arrays, null and JSON primitives', { timeoutMs: 20_000 }, async ($, on) => {
  const fake = fakeBridge(on)
  try {
    await start($, fake)
    await spawn($, fake)
    fake.tools = ['StructuredOutput']
    for (const [index, text] of ['[]', 'null', '24'].entries()) {
      fake.waitQueue = [completed(`turn-${index + 1}`, text)]
      await awaitCall($, 'a1')
      const next = await step($, 'a1', index + 1)
      if (index < 2) expect(next.chunks[0]).toMatchObject({ kind: 'tool', name: 'mcp__codex__codex_await' })
      else {
        expect(next.result.stopReason).toBe('end_turn')
        expect(next.result.answer).toContain('Codex result:\n\n24')
      }
    }
    expect(fake.rpcs.filter(rpc => rpc.method === 'turn/start')).toHaveLength(3)
  } finally { done(fake) }
})

test('a finished job with repeated completion hook failures ends with the error and result', { timeoutMs: 20_000 }, async ($, on) => {
  const fake = fakeBridge(on)
  try {
    await start($, fake)
    await spawn($, fake)
    fake.waitQueue = [completed('turn-1', 'finished result')]
    await awaitCall($, 'a1')
    fake.listError = 'agent list unavailable'
    for (let index = 1; index <= 2; index += 1) {
      expect((await step($, 'a1', index)).chunks[0]).toMatchObject({ kind: 'tool', name: 'mcp__codex__codex_await' })
    }
    const ended = await step($, 'a1', 3)
    expect(ended.result.stopReason).toBe('end_turn')
    expect(ended.result.answer).toContain('failed after 3 completion attempts')
    expect(ended.result.answer).toContain('agent list unavailable')
    expect(ended.result.answer).toContain('finished result')
    expect(fake.modelSteps).toBe(0)
  } finally { done(fake) }
})

const RESTARTED = 'Codex turn interrupted: the turn was lost when the Codex process restarted; a SendMessage to its agent starts a new turn on the thread'

test('a failed or lost Codex turn ends the wrapper with the reason', { timeoutMs: 20_000 }, async ($, on) => {
  const fake = fakeBridge(on)
  await start($, fake)
  await spawn($, fake)
  // A daemon that restarted mid-turn (#3): the new one never ran the turn, so the job is interrupted, resumable by SendMessage, not failed.
  await stopRelay(fake)
  push(fake, { type: 'ready', socket: '/tmp/cxb-test/s', reattached: false, active: {} })
  expect(await awaitCall($, 'a1').then(ran => ran.result)).toBe(RESTARTED)
  expect(await finalOf($, 'a1', 1)).toBe(RESTARTED)
  expect((await agentsOf(fake)).a1).toMatchObject({ status: 'interrupted', currentTurnId: null })

  // A turn that did not start: the wrapper still runs, and ends with why.
  fake.rpcErrors['turn/start'] = 'thread busy'
  await spawn($, fake, 'y')
  expect(await finalOf($, 'a2')).toBe('Codex failed: the Codex turn did not start: thread busy')

  // codex_await serves codex:* agents alone.
  expect((await $.tool.call({ tool: 'mcp__codex__codex_await' } as never)).deny).toContain('codex:* agents only')
  expect(wrapperAnswer({ status: 'interrupted', error: null } as unknown as CodexAgent)).toBe('Codex turn interrupted.')
  expect(wrapperAnswer({ status: 'idle', lastMessage: '' } as unknown as CodexAgent)).toBe('(Codex finished without a final message.)')
  done(fake)
})

test('a codex-msg message returns codex_await early and goes to main as the agent\'s own SendMessage call, verbatim (#21)', { timeoutMs: 20_000 }, async ($, on) => {
  const fake = fakeBridge(on)
  await start($, fake)
  const agent = await spawn($, fake)
  const question = 'Which DB should I use?\n\n  keep *this* exactly '
  fake.waitQueue = [{ status: 'timeout' }, { status: 'message', messages: [question] }]
  expect((await awaitCall($, 'a1')).result).toBe(`Codex sent a message for main:\n\n${question}`)
  expect(fake.waits.map(wait => wait.msgKey)).toEqual([agent.msgKey, agent.msgKey])

  // The relay is a1's own call ($.agent.call), judged by the engine as its model's call would be: no step
  // the plugin answers carries a SendMessage call, which auto mode's classifier gives no verdict for.
  const relay = await step($, 'a1', 1)
  expect(relay.result.toolUses.map(use => use.name)).toEqual(['mcp__codex__codex_await'])
  expect(relay.chunks.some(chunk => chunk.kind === 'tool' && chunk.name === 'SendMessage')).toBe(false)
  expect(fake.agentCalls).toEqual([{ tool: 'SendMessage', input: { to: 'main', summary: 'Codex: Which DB should I use?', message: question }, agentId: 'a1' }])
  // The plugin lifts no permission check on SendMessage: that allow is what sec-default discards.
  expect(await $.tool.check({ tool: 'SendMessage', input: fake.agentCalls[0]!.input, tool_use_id: 'toolu_any', agentId: 'a1' } as never)).toMatchObject({ decision: 'ask' })
  expect((await agentsOf(fake)).a1?.outbox).toEqual([])
  expect(fake.disk.a1?.digest).toEqual(['message to main: Which DB should I use?'])
  expect(steersOn(fake, 'th-1')).toEqual([])

  // A message sent just before the turn ended goes out ahead of the result, in the hand-back's step.
  fake.waitQueue = [completed('turn-1', 'RESULT'), { status: 'message', messages: ['late note'] }]
  expect((await awaitCall($, 'a1')).result).toBe('RESULT')
  expect(fake.waits.at(-1)).toMatchObject({ threadId: 'th-1', msgKey: agent.msgKey, timeoutMs: 1 })
  expect(await finalOf($, 'a1', 2)).toBe('RESULT')
  expect(fake.agentCalls.at(-1)).toMatchObject({ tool: 'SendMessage', input: { to: 'main', message: 'late note' }, agentId: 'a1' })
  expect(fake.modelSteps).toBe(0)
  done(fake)
})

test('a reply to a Codex question reaches the running Codex turn as a steer', { timeoutMs: 20_000 }, async ($, on) => {
  const fake = fakeBridge(on)
  await start($, fake)
  await spawn($, fake)
  fake.waitQueue = [{ status: 'message', messages: ['What is the secret word?'] }]
  await awaitCall($, 'a1')
  await step($, 'a1', 1)
  expect(await send($, 'a1', 'The secret word is MANGO.')).toEqual({ isDelivered: true })
  expect(fake.rpcs.filter(rpc => rpc.method === 'turn/steer').map(rpc => rpc.params)).toEqual([
    { threadId: 'th-1', expectedTurnId: 'turn-1', input: [{ type: 'text', text: 'The secret word is MANGO.', text_elements: [] }] },
  ])
  expect(fake.rpcs.filter(rpc => rpc.method === 'turn/start')).toHaveLength(1)
  done(fake)
})

test('message_agent with `to` goes to that agent as the job\'s own SendMessage; a Codex recipient learns the sender', { timeoutMs: 20_000 }, async ($, on) => {
  const fake = fakeBridge(on)
  await start($, fake)
  await spawn($, fake, 'sleep 20', { name: 'peer_a' })
  await spawn($, fake, 'sleep 20', { name: 'peer_b' })
  fake.waitQueue = [{ status: 'message', messages: [{ text: 'ping', to: 'peer_b' }] }]
  expect((await awaitCall($, 'a1')).result).toBe('Codex sent a message for peer_b:\n\nping')
  await step($, 'a1', 1)
  expect(fake.agentCalls).toEqual([{ tool: 'SendMessage', input: { to: 'peer_b', summary: 'Codex: ping', message: 'ping' }, agentId: 'a1' }])
  expect(fake.disk.a1?.digest).toEqual(['message to peer_b: ping'])

  // The engine delivers it from a1's loop: Codex peer_b reads who wrote.
  expect(await $.session.send({ to: 'peer_b', text: 'ping', origin: { kind: 'model' }, agentId: 'a1' } as never)).toEqual({ isDelivered: true })
  expect(fake.rpcs.filter(rpc => rpc.method === 'turn/steer').map(rpc => rpc.params)).toEqual([
    { threadId: 'th-2', expectedTurnId: 'turn-2', input: [{ type: 'text', text: 'Message from agent peer_a:\n\nping', text_elements: [] }] },
  ])
  done(fake)
})

test('a message to a name no agent has is not sent; Codex is told instead', { timeoutMs: 20_000 }, async ($, on) => {
  const fake = fakeBridge(on)
  await start($, fake)
  await spawn($, fake, 'sleep 20', { name: 'peer_a' })
  fake.waitQueue = [{ status: 'message', messages: [{ text: 'hello?', to: 'ghost' }] }]
  await awaitCall($, 'a1')
  const next = await step($, 'a1', 1)
  expect(next.result.toolUses[0]?.name).toBe('mcp__codex__codex_await')
  expect(fake.delivered).toEqual([])
  expect(fake.rpcs.filter(rpc => rpc.method === 'turn/steer').map(rpc => (rpc.params.input as { text: string }[])[0]?.text)).toEqual([
    'Message to ghost not delivered: no agent of this session has that name. list_agents shows the agents you can message.',
  ])
  done(fake)
})

/** a1's Codex turn has a message for peer_b, which a1's next step relays. */
async function queueToPeer($: Engine, fake: ReturnType<typeof fakeBridge>): Promise<void> {
  await start($, fake)
  await spawn($, fake, 'sleep 20', { name: 'peer_a' })
  await spawn($, fake, 'sleep 20', { name: 'peer_b' })
  fake.waitQueue = [{ status: 'message', messages: [{ text: 'ping', to: 'peer_b' }] }]
  await awaitCall($, 'a1')
}

const steersOn = (fake: ReturnType<typeof fakeBridge>, threadId: string) =>
  fake.rpcs.filter(rpc => rpc.method === 'turn/steer' && rpc.params.threadId === threadId).map(rpc => (rpc.params.input as { text: string }[])[0]?.text)

const NO_VERDICT = 'The server-side auto mode classifier gave no verdict for SendMessage: the request that produced this action did not ask for one.'

test('a relay Claude Code refused comes back to Codex as not delivered, in the same step and once (#21)', { timeoutMs: 20_000 }, async ($, on) => {
  const fake = fakeBridge(on)
  await queueToPeer($, fake)
  fake.agentCallDeny = NO_VERDICT
  expect((await step($, 'a1', 1)).result.toolUses[0]?.name).toBe('mcp__codex__codex_await')
  expect(steersOn(fake, 'th-1')).toEqual([`Message to peer_b not delivered: ${NO_VERDICT}`])
  await step($, 'a1', 2)
  expect(steersOn(fake, 'th-1')).toHaveLength(1)
  done(fake)
})

test("a relay whose SendMessage tool answered an error comes back to Codex as not delivered (#21)", { timeoutMs: 20_000 }, async ($, on) => {
  const fake = fakeBridge(on)
  await queueToPeer($, fake)
  fake.agentCallError = 'peer_b is not accepting messages'
  await step($, 'a1', 1)
  expect(steersOn(fake, 'th-1')).toEqual(['Message to peer_b not delivered: peer_b is not accepting messages'])
  done(fake)
})

test("a relay a session.send hook refused, which SendMessage answers as success false with no isError, comes back to Codex as not delivered (#21)", { timeoutMs: 20_000 }, async ($, on) => {
  const fake = fakeBridge(on)
  await queueToPeer($, fake)
  fake.agentCallNotSent = 'Codex did not take the message: thread busy'
  expect((await step($, 'a1', 1)).result.toolUses[0]?.name).toBe('mcp__codex__codex_await')
  expect(steersOn(fake, 'th-1')).toEqual(['Message to peer_b not delivered: Not sent: a plugin hook refused it (Codex did not take the message: thread busy).'])
  expect((await agentsOf(fake)).a1?.outbox).toEqual([])
  await step($, 'a1', 2)
  expect(fake.agentCalls).toHaveLength(1)
  expect(steersOn(fake, 'th-1')).toHaveLength(1)
  done(fake)
})

test('a delivered relay sends Codex nothing', { timeoutMs: 20_000 }, async ($, on) => {
  const fake = fakeBridge(on)
  await queueToPeer($, fake)
  await step($, 'a1', 1)
  expect(fake.agentCalls).toHaveLength(1)
  expect(steersOn(fake, 'th-1')).toEqual([])
  done(fake)
})

test("a relay's outcome does not depend on the transcript, which a Workflow's may not let the plugin read", { timeoutMs: 20_000 }, async ($, on) => {
  const fake = fakeBridge(on)
  await queueToPeer($, fake)
  fake.messagesDeny = 'unreadable Workflow transcript'
  fake.agentCallDeny = 'denied'
  expect((await step($, 'a1', 1)).result.toolUses[0]?.name).toBe('mcp__codex__codex_await')
  expect(steersOn(fake, 'th-1')).toEqual(['Message to peer_b not delivered: denied'])
  done(fake)
})

/** A promise the test settles: what holds a relay while it waits on a verdict. */
function gate(): { held: Promise<void>; open: () => void } {
  let open = () => undefined as void
  const held = new Promise<void>(resolve => (open = resolve))
  return { held, open }
}

/** a1's Codex turn ended with RESULT and these messages queued ahead of it. */
async function endWithMessages($: Engine, fake: ReturnType<typeof fakeBridge>, messages: unknown[]): Promise<void> {
  await start($, fake)
  await spawn($, fake, 'sleep 20', { name: 'late' })
  fake.waitQueue = [completed('turn-1', 'RESULT'), { status: 'message', messages }]
  expect((await awaitCall($, 'a1')).result).toBe('RESULT')
}

test('a refused relay after the Codex turn ended is logged for the user and starts no turn', { timeoutMs: 20_000 }, async ($, on) => {
  const fake = fakeBridge(on)
  await endWithMessages($, fake, ['late note', { text: 'hello?', to: 'ghost' }])
  fake.agentCallDeny = 'denied'
  const rpcs = fake.rpcs.length
  expect(await finalOf($, 'a1', 1)).toBe('RESULT')
  expect(fake.rpcs.slice(rpcs).filter(rpc => rpc.method === 'turn/steer' || rpc.method === 'turn/start')).toEqual([])
  expect(fake.logs).toContain("codex: late's message to main was not delivered: denied. Its Codex turn had ended.")
  expect(fake.logs).toContain("codex: late's message to ghost was not delivered: no agent of this session has that name. list_agents shows the agents you can message.. Its Codex turn had ended.")
  done(fake)
})

test('a message whose relay failed before it was sent stays queued, and the next step sends it', { timeoutMs: 20_000 }, async ($, on) => {
  const fake = fakeBridge(on)
  await start($, fake)
  await spawn($, fake)
  fake.waitQueue = [{ status: 'message', messages: ['ping'] }]
  await awaitCall($, 'a1')
  // The step's reconcile reads the agent list first; the relay's recipient lookup is the second read.
  fake.listFailsAt = 2
  expect((await step($, 'a1', 1)).result.toolUses[0]?.name).toBe('mcp__codex__codex_await')
  expect(fake.agentCalls).toEqual([])
  await step($, 'a1', 2)
  expect(fake.agentCalls).toMatchObject([{ tool: 'SendMessage', input: { to: 'main', message: 'ping' }, agentId: 'a1' }])
  expect((await agentsOf(fake)).a1?.outbox).toEqual([])
  done(fake)
})

/**
 * The person's stop of a wrapper's turn, once the test's `fake.stop` settles: a plugin above the one
 * under test ends the step in flight, which aborts its next.signal, as the engine does. Steps after
 * that one run on. An inline plugin closes over nothing of the test file, so it waits on the stop
 * through the fake (a read of STOP_PATH).
 */
const stopper: Plugin = {
  name: 'stopper',
  tier: 'prepend',
  register(on) {
    let hasStopped = false
    on('turn.step', async function* ($, e, next) {
      const stream = next(e)
      const pending = stream.next()
      const never = new Promise<never>(() => undefined)
      const stop = hasStopped ? never : $.fs.read('/test/stop').then(() => 'stop' as const, () => never)
      const first = await Promise.race([pending, stop])
      if (first === 'stop') {
        hasStopped = true
        // The step beneath runs on after the stop; no one reads what it ends with.
        pending.catch(() => undefined)
        return { turnId: e.turnId, index: e.index, answer: 'stopped', toolUses: [], stopReason: 'end_turn' as const, usage: null }
      }
      if (first.done) return first.value
      yield first.value
      return yield* stream
    })
  },
}

/** What the stopper reads to wait on the person's stop. */
const STOP_PATH = '/test/stop'

test('a stop that cuts a relay waiting on its verdict keeps the message queued, and the next step sends it', { plugins: [stopper], timeoutMs: 20_000 }, async ($, on) => {
  const fake = fakeBridge(on)
  await start($, fake)
  await spawn($, fake)
  fake.waitQueue = [{ status: 'message', messages: ['ping'] }]
  await awaitCall($, 'a1')
  const { held, open } = gate()
  fake.agentCallHold = held
  const cut = gate()
  fake.stop = cut.held
  const relay = step($, 'a1', 1)
  await until(fake, async () => fake.agentCalls.length === 1, 'the relay')
  cut.open()
  expect((await relay).result.answer).toBe('stopped')
  await until(fake, async () => fake.agentCallCuts === 1, 'the cut')
  await fake.clock.settle()
  // A later Yes changes nothing: the cut call is over, and Codex hears of no failure.
  open()
  await fake.clock.settle()
  expect((await agentsOf(fake)).a1?.outbox).toMatchObject([{ text: 'ping' }])
  expect(steersOn(fake, 'th-1')).toEqual([])
  await step($, 'a1', 2)
  expect(fake.agentCalls.map(call => call.input.message)).toEqual(['ping', 'ping'])
  expect((await agentsOf(fake)).a1?.outbox).toEqual([])
  done(fake)
})

test('a relay delivered before a stop took hold leaves the queue, so the next step does not send it again', { plugins: [stopper], timeoutMs: 20_000 }, async ($, on) => {
  const fake = fakeBridge(on)
  await start($, fake)
  await spawn($, fake)
  fake.waitQueue = [{ status: 'message', messages: ['ping', 'pong'] }]
  await awaitCall($, 'a1')
  // 'ping' is delivered; the stop takes hold while 'pong' waits on its verdict.
  const { held, open } = gate()
  fake.agentCallHold = held
  fake.agentCallsUnheld = 1
  const cut = gate()
  fake.stop = cut.held
  const relay = step($, 'a1', 1)
  await until(fake, async () => fake.agentCalls.length === 2, 'the second relay')
  expect((await agentsOf(fake)).a1?.outbox).toMatchObject([{ text: 'pong' }])
  cut.open()
  expect((await relay).result.answer).toBe('stopped')
  await until(fake, async () => fake.agentCallCuts === 1, 'the cut')
  open()
  await fake.clock.settle()
  expect((await agentsOf(fake)).a1?.outbox).toMatchObject([{ text: 'pong' }])
  await step($, 'a1', 2)
  expect(fake.agentCalls.map(call => call.input.message)).toEqual(['ping', 'pong', 'pong'])
  expect((await agentsOf(fake)).a1?.outbox).toEqual([])
  done(fake)
})

test("a relay's SendMessage meets the plugin's session.send hook while the call runs: a Codex peer reads who wrote", { timeoutMs: 20_000 }, async ($, on) => {
  const fake = fakeBridge(on)
  await queueToPeer($, fake)
  const { held, open } = gate()
  fake.agentCallHold = held
  const relay = step($, 'a1', 1)
  await until(fake, async () => fake.agentCalls.length === 1, 'the relay')
  // The engine's SendMessage tool delivers from a1's loop before the call resolves. A test's own hook
  // calls nothing on $, so the test raises it.
  expect(await $.session.send({ to: 'peer_b', text: 'ping', origin: { kind: 'model' }, agentId: 'a1' } as never)).toEqual({ isDelivered: true })
  open()
  await relay
  expect(steersOn(fake, 'th-2')).toEqual(['Message from agent peer_a:\n\nping'])
  expect(steersOn(fake, 'th-1')).toEqual([])
  expect((await agentsOf(fake)).a1?.outbox).toEqual([])
  done(fake)
})

test('a notice whose steer fails is logged for the user with the reason', { timeoutMs: 20_000 }, async ($, on) => {
  const fake = fakeBridge(on)
  await start($, fake)
  await spawn($, fake)
  fake.waitQueue = [{ status: 'message', messages: ['ping'] }]
  await awaitCall($, 'a1')
  fake.agentCallDeny = 'denied'
  fake.rpcErrors['turn/steer'] = 'bridge unavailable'
  await step($, 'a1', 1)
  expect(fake.logs.some(line => line.includes('its message to main was not delivered (denied) failed:') && line.includes('bridge unavailable'))).toBe(true)
  done(fake)
})

test('nameless codex:* spawns use unique task slugs in the job, roster and messaging without rewriting native names', { timeoutMs: 20_000 }, async ($, on) => {
  const fake = fakeBridge(on)
  await start($, fake)
  const extra = { name: undefined, subagentType: 'codex:sol', description: 'Count CWD entries!' }
  const first = await spawn($, fake, 'count entries', extra)
  const second = await spawn($, fake, 'count entries', extra)
  expect(first.name).toBe('sol-count-cwd-entries')
  expect(second.name).toBe('sol-count-cwd-entries-2')
  expect(fake.spawned.map(agent => agent.name)).toEqual([undefined, undefined])
  expect(fake.rosters.at(-1)).toContain('- sol-count-cwd-entries (codex:sol, running)')
  expect(fake.rosters.at(-1)).toContain('- sol-count-cwd-entries-2 (codex:sol, running)')
  expect(await send($, String(first.name), 'also count hidden entries')).toEqual({ isDelivered: true })
  expect(fake.delivered.at(-1)?.to).toBe('a1')
  expect(await $.session.send({ to: String(second.name), text: 'hello', origin: { kind: 'model' }, agentId: 'a1' })).toEqual({ isDelivered: true })
  expect(fake.rpcs.filter(rpc => rpc.method === 'turn/steer').at(-1)?.params.input).toEqual([{ type: 'text', text: 'Message from agent sol-count-cwd-entries:\n\nhello', text_elements: [] }])
  expect(fake.rpcs.find(rpc => rpc.method === 'turn/steer')?.params).toMatchObject({ threadId: 'th-1' })
  push(fake, note('turn/completed', { threadId: 'th-1', turn: { id: 'turn-1', status: 'completed', items: [] } }))
  await until(fake, async () => (await agentsOf(fake)).a1?.status === 'idle', 'first job finished')
  fake.agentList = fake.agentList.filter(agent => agent.id !== 'a1')
  const third = await spawn($, fake, 'count entries', extra)
  expect(third.name).toBe('sol-count-cwd-entries-3')
  done(fake)
})

test('simultaneous nameless spawns reserve different names', { timeoutMs: 20_000 }, async ($, on) => {
  const fake = fakeBridge(on)
  await start($, fake)
  const extra = { name: undefined, description: 'Same task' }
  const spawned = await Promise.all([$.agent.spawn(spawnInput('x', extra)), $.agent.spawn(spawnInput('x', extra))])
  expect(spawned.every(agent => agent.deny === undefined)).toBe(true)
  expect(fake.spawned.map(agent => agent.name)).toEqual([undefined, undefined])
  await fake.clock.settle()
  expect(Object.values(await agentsOf(fake)).map(agent => agent.name).sort()).toEqual(['luna-same-task', 'luna-same-task-2'])
  done(fake)
})

test('generated names fall back to label, prompt or agent and stay short', { timeoutMs: 20_000 }, async ($, on) => {
  const fake = fakeBridge(on)
  fake.agentIds.push('a4')
  await start($, fake)
  for (const [extra, prompt, expected] of [
    [{ description: '', label: 'Use LABEL' }, 'prompt', 'luna-use-label'],
    [{ description: ' ', label: '' }, 'Use PROMPT!', 'luna-use-prompt'],
    [{ description: '!!!' }, 'prompt', 'luna-agent'],
    [{ description: 'A very long description with plenty of extra words' }, 'prompt', 'luna-a-very-long-description-w'],
  ] as const) {
    const agent = await spawn($, fake, prompt, { ...extra, name: ' ' })
    expect(agent.name).toBe(expected)
  }
  done(fake)
})

test('an explicit codex:* name must be free; list_agents reads the agents the plugin sends the bridge', { timeoutMs: 20_000 }, async ($, on) => {
  const fake = fakeBridge(on)
  await start($, fake)
  await spawn($, fake, 'sleep 20', { name: 'peer_a' })
  expect((await $.agent.spawn(spawnInput('x', { name: 'peer_a' }))).deny).toContain('the name peer_a is taken')
  expect((await $.agent.spawn(spawnInput('x', { name: 'main' }))).deny).toContain('the name main is taken')
  expect(fake.rosters.at(-1)).toBe('- main (the Claude Code session that started the jobs)\n- peer_a (codex:luna, running)')
  done(fake)
})


test('SendMessage steers a running Codex turn and starts a new one once it ended, then delivers', { timeoutMs: 20_000 }, async ($, on) => {
  const fake = fakeBridge(on)
  await start($, fake)
  const spawned = await spawn($, fake, 'effort: low\ntask', { name: 'helper' })

  expect(await send($, 'a1', 'also say BANANA')).toEqual({ isDelivered: true })
  expect(fake.rpcs.find(rpc => rpc.method === 'turn/steer')?.params).toMatchObject({ threadId: 'th-1', expectedTurnId: 'turn-1', input: [{ text: 'also say BANANA' }] })
  expect(fake.delivered).toEqual([{ to: 'a1', text: 'also say BANANA' }])

  push(fake, note('turn/completed', { threadId: 'th-1', turn: { id: 'turn-1', status: 'completed', items: [] } }))
  await until(fake, async () => (await agentsOf(fake)).a1?.status === 'idle', 'idle')

  // By the name the Agent call gave: a new turn on the same thread, before the delivery resumes the subagent.
  await send($, 'helper', 'next task')
  const starts = fake.rpcs.filter(rpc => rpc.method === 'turn/start')
  expect(starts).toHaveLength(2)
  expect(starts[1]?.params).toMatchObject({ threadId: 'th-1', input: [{ text: 'next task' }], sandboxPolicy: { type: 'workspaceWrite' } })
  expect((await agentsOf(fake)).a1).toMatchObject({ status: 'running', currentTurnId: 'turn-2' })
  // The delivery resumes the subagent through agent.spawn (#4): it keeps the job, its thread and its settings.
  const resumed = await $.agent.spawn(spawnInput('next task', { name: 'helper', resume: { agentId: 'a1' } }))
  expect(resumed).toMatchObject({ agentId: 'a1' })
  expect(fake.rpcs.filter(rpc => rpc.method === 'thread/start')).toHaveLength(1)
  expect(fake.rpcs.filter(rpc => rpc.method === 'turn/start')).toHaveLength(2)
  expect(Object.keys(await agentsOf(fake))).toEqual(['a1'])
  expect((await agentsOf(fake)).a1).toMatchObject({ name: 'helper', effort: 'low', threadId: 'th-1' })
  expect(spawned).toMatchObject({ effort: 'low' })
  // A resume with no saved thread (a wiped or never-written record) is refused, not run as a new job.
  fake.agentList.push({ id: 'a9', type: 'codex:luna' })
  for (const agentId of ['a9', 'zz']) {
    const refused = await $.agent.spawn(spawnInput('next task', { name: 'helper', resume: { agentId } }))
    expect(refused.deny).toBe(`codex: no saved Codex thread for agent ${agentId}; start a new codex:* agent`)
  }
  expect(fake.rpcs.filter(rpc => rpc.method === 'thread/start')).toHaveLength(1)
  fake.agentList.pop()
  expect((await step($, 'a1', 0)).result.stopReason).toBe('tool_use')

  // Refused when Codex refuses it; anyone else's messages pass untouched.
  push(fake, note('turn/completed', { threadId: 'th-1', turn: { id: 'turn-2', status: 'completed', items: [] } }))
  await until(fake, async () => (await agentsOf(fake)).a1?.status === 'idle', 'idle again')
  fake.rpcErrors['turn/start'] = 'no such thread'
  const refused = await send($, 'a1', 'again')
  expect(refused).toMatchObject({ isDelivered: false, reason: 'Codex did not take the message: no such thread' })
  const rpcs = fake.rpcs.length
  await send($, 'someone-else', 'hi')
  expect(fake.rpcs).toHaveLength(rpcs)
  expect(fake.delivered.map(one => one.to)).toEqual(['a1', 'helper', 'someone-else'])
  done(fake)
})

const releases = (fake: Fake) => fake.rpcs.filter(rpc => rpc.method === 'thread/unsubscribe').map(rpc => rpc.params)

test('an ended turn releases its thread, so Codex unloads it and stops its MCP servers; the next turn resumes it first', { timeoutMs: 20_000 }, async ($, on) => {
  const fake = fakeBridge(on)
  await start($, fake)
  const agent = await spawn($, fake)
  expect(releases(fake)).toEqual([])
  push(fake, note('turn/completed', { threadId: 'th-1', turn: { id: 'turn-1', status: 'completed', items: [] } }))
  await until(fake, async () => releases(fake).length === 1, 'the release')
  expect(releases(fake)).toEqual([{ threadId: 'th-1' }])

  // SendMessage after the release: the thread is resumed, codex-msg included, before the new turn.
  const before = fake.rpcs.length
  expect(await send($, 'a1', 'next task')).toEqual({ isDelivered: true })
  expect(fake.rpcs.slice(before).map(rpc => rpc.method)).toEqual(['thread/resume', 'turn/start'])
  const resumed = fake.rpcs[before]?.params as { threadId: string; config: { mcp_servers: { claude_agents: { args: string[] } } } }
  expect(resumed.threadId).toBe('th-1')
  expect(resumed.config.mcp_servers.claude_agents.args.slice(1)).toEqual(['/tmp/cxb-test/s', agent.msgKey])

  // That turn's end releases it again; a repeated end does not.
  push(fake, note('turn/completed', { threadId: 'th-1', turn: { id: 'turn-2', status: 'completed', items: [] } }))
  await until(fake, async () => releases(fake).length === 2, 'the second release')
  push(fake, note('turn/completed', { threadId: 'th-1', turn: { id: 'turn-2', status: 'completed', items: [] } }))
  for (let i = 0; i < 5; i += 1) await fake.clock.settle()
  expect(releases(fake)).toHaveLength(2)
  done(fake)
})

test('a late end of an earlier turn neither ends nor releases the turn started after it', { timeoutMs: 20_000 }, async ($, on) => {
  const fake = fakeBridge(on)
  await start($, fake)
  await spawn($, fake)
  // The wrapper learns of the end from /wait before the notification lands, and a new turn starts.
  fake.waitQueue = [completed('turn-1', 'R')]
  expect((await awaitCall($, 'a1')).result).toBe('R')
  await send($, 'a1', 'more')
  expect((await agentsOf(fake)).a1).toMatchObject({ status: 'running', currentTurnId: 'turn-2' })

  push(fake, note('turn/completed', { threadId: 'th-1', turn: { id: 'turn-1', status: 'completed', items: [] } }))
  for (let i = 0; i < 5; i += 1) await fake.clock.settle()
  expect((await agentsOf(fake)).a1).toMatchObject({ status: 'running', currentTurnId: 'turn-2' })
  expect(releases(fake)).toEqual([])

  push(fake, note('turn/completed', { threadId: 'th-1', turn: { id: 'turn-2', status: 'completed', items: [] } }))
  await until(fake, async () => releases(fake).length === 1, 'the release')
  done(fake)
})

test('a failed turn end releases its thread too, so its MCP servers stop; the next SendMessage resumes it first', { timeoutMs: 20_000 }, async ($, on) => {
  const fake = fakeBridge(on)
  await start($, fake)
  await spawn($, fake)
  push(fake, note('turn/completed', { threadId: 'th-1', turn: { id: 'turn-1', status: 'failed', error: { message: 'boom' }, items: [] } }))
  await until(fake, async () => releases(fake).length === 1, 'the release')
  expect((await agentsOf(fake)).a1).toMatchObject({ status: 'failed' })

  const before = fake.rpcs.length
  expect(await send($, 'a1', 'try again')).toEqual({ isDelivered: true })
  expect(fake.rpcs.slice(before).map(rpc => rpc.method)).toEqual(['thread/resume', 'turn/start'])
  expect((await agentsOf(fake)).a1).toMatchObject({ status: 'running', currentTurnId: 'turn-2' })
  done(fake)
})

test('a steer that timed out is not sent again as a new turn; a refused steer starts one', { timeoutMs: 20_000 }, async ($, on) => {
  const fake = fakeBridge(on)
  await start($, fake)
  await spawn($, fake)
  const starts = () => fake.rpcs.filter(rpc => rpc.method === 'turn/start').length

  // Codex may have taken a steer whose answer timed out: the message is reported not delivered, never sent twice.
  fake.rpcErrors['turn/steer'] = 'turn/steer timed out after 25000 ms'
  expect(await send($, 'a1', 'also this')).toEqual({ isDelivered: false, reason: 'Codex did not take the message: turn/steer timed out after 25000 ms' })
  expect(starts()).toBe(1)
  expect((await agentsOf(fake)).a1).toMatchObject({ status: 'running', currentTurnId: 'turn-1' })

  // Codex refuses a steer when the turn has ended: a new turn takes the message.
  fake.rpcErrors['turn/steer'] = 'no active turn to steer'
  expect(await send($, 'a1', 'and this')).toEqual({ isDelivered: true })
  expect(starts()).toBe(2)
  fake.rpcErrors['turn/steer'] = 'expected active turn id `turn-2` but found `turn-9`'
  expect(await send($, 'a1', 'and that')).toEqual({ isDelivered: true })
  expect(starts()).toBe(3)
  done(fake)
})

test('two messages to an idle job start one turn: the second steers it', { timeoutMs: 20_000 }, async ($, on) => {
  const fake = fakeBridge(on)
  await start($, fake)
  await spawn($, fake)
  push(fake, note('turn/completed', { threadId: 'th-1', turn: { id: 'turn-1', status: 'completed', items: [] } }))
  await until(fake, async () => (await agentsOf(fake)).a1?.status === 'idle', 'idle')

  expect(await Promise.all([send($, 'a1', 'first'), send($, 'a1', 'second')])).toEqual([{ isDelivered: true }, { isDelivered: true }])
  const starts = fake.rpcs.filter(rpc => rpc.method === 'turn/start')
  expect(starts.map(rpc => (rpc.params.input as { text: string }[])[0]?.text)).toEqual(['sleep 20', 'first'])
  expect(fake.rpcs.filter(rpc => rpc.method === 'turn/steer').map(rpc => rpc.params)).toMatchObject([{ expectedTurnId: 'turn-2', input: [{ text: 'second' }] }])
  done(fake)
})

test('a spawn that fails after its Codex thread started releases the thread', { timeoutMs: 20_000 }, async ($, on) => {
  const fake = fakeBridge(on)
  await start($, fake)
  fake.spawnError = 'spawn exploded'
  await $.agent.spawn(spawnInput('task')).catch(() => undefined)
  await until(fake, async () => releases(fake).length === 1, 'the release')
  expect(releases(fake)).toEqual([{ threadId: 'th-1' }])
  expect(fake.rpcs.filter(rpc => rpc.method === 'turn/start')).toHaveLength(0)
  done(fake)
})

test('TaskStop: an aborted wrapper turn interrupts the Codex turn', { timeoutMs: 20_000 }, async ($, on) => {
  const fake = fakeBridge(on)
  await start($, fake)
  await spawn($, fake)
  // A missed interrupt is sent again while the bridge still reports the turn running; it stops once the turn ended.
  fake.rpcErrors['turn/interrupt'] = 'connection reset'
  fake.waitQueue = [{ status: 'timeout', turnId: 'turn-1' }, { status: 'timeout', turnId: 'turn-1' }, { status: 'idle', turn: null }]
  await $.turn.complete({ answer: '', durationMs: 5, isAborted: true, turnId: 't-a1', agentId: 'a1', reason: 'aborted' })
  const interrupts = () => fake.rpcs.filter(rpc => rpc.method === 'turn/interrupt').map(rpc => rpc.params)
  expect(interrupts()).toEqual([{ threadId: 'th-1', turnId: 'turn-1' }, { threadId: 'th-1', turnId: 'turn-1' }])
  expect(fake.waits.map(wait => wait.threadId)).toEqual(['th-1', 'th-1', 'th-1'])
  // The interrupted turn's end releases the thread.
  push(fake, note('turn/completed', { threadId: 'th-1', turn: { id: 'turn-1', status: 'interrupted', items: [] } }))
  await until(fake, async () => releases(fake).length === 1, 'the release')
  // A turn that ended normally, or the main loop's, interrupts nothing.
  await $.turn.complete({ answer: 'x', durationMs: 5, isAborted: false, turnId: 't-a1', agentId: 'a1', reason: 'answer' })
  await $.turn.complete({ answer: '', durationMs: 5, isAborted: true, turnId: 'main', reason: 'aborted' })
  expect(interrupts()).toHaveLength(2)

  // A turn the bridge keeps reporting running gets three interrupts at most.
  await spawn($, fake, 'y')
  await $.turn.complete({ answer: '', durationMs: 5, isAborted: true, turnId: 't-a2', agentId: 'a2', reason: 'aborted' })
  expect(interrupts().slice(2)).toEqual([0, 1, 2].map(() => ({ threadId: 'th-2', turnId: 'turn-2' })))
  done(fake)
})

test('an approval asks the person and posts the reply; a dismissed dialog declines', { timeoutMs: 20_000 }, async ($, on) => {
  const fake = fakeBridge(on)
  await start($, fake)
  await spawn($, fake, 'sleep 20', { name: 'sleeper' })

  push(fake, { type: 'request', id: 7, method: 'item/commandExecution/requestApproval', params: { threadId: 'th-1', command: "/bin/zsh -lc 'touch /x'" } })
  await until(fake, async () => fake.replies.length === 1, 'first reply')
  expect(fake.asked[0]).toContain('Codex sleeper (gpt-6-luna) wants to run: touch /x')
  expect(fake.replies[0]).toEqual({ id: 7, result: { decision: 'accept' } })

  fake.askAnswer = null
  push(fake, { type: 'request', id: 8, method: 'item/fileChange/requestApproval', params: { threadId: 'th-1' } })
  await until(fake, async () => fake.replies.length === 2, 'second reply')
  expect(fake.replies[1]).toEqual({ id: 8, result: { decision: 'decline' } })

  fake.askAnswer = 'Allow for session'
  push(fake, { type: 'request', id: 9, method: 'item/commandExecution/requestApproval', params: { threadId: 'th-1', command: 'ls' } })
  await until(fake, async () => fake.replies.length === 3, 'third reply')
  expect(fake.replies[2]).toEqual({ id: 9, result: { decision: 'acceptForSession' } })
  // No rule proposed: no "Allow always".
  expect(fake.askedOptions[0]).toEqual(['Allow once', 'Allow for session', 'Deny'])

  // A proposed rule: "Allow always" answers with it, so Codex persists it.
  fake.askAnswer = 'Allow always'
  const rule = ['touch', '/x']
  push(fake, { type: 'request', id: 10, method: 'item/commandExecution/requestApproval', params: { threadId: 'th-1', command: 'touch /x', proposedExecpolicyAmendment: rule } })
  await until(fake, async () => fake.replies.length === 4, 'fourth reply')
  expect(fake.askedOptions[3]).toEqual(['Allow once', 'Allow for session', 'Allow always', 'Deny'])
  expect(fake.replies[3]).toEqual({ id: 10, result: { decision: { acceptWithExecpolicyAmendment: { execpolicy_amendment: rule } } } })

  // Codex's reviewer (approvals: auto) is recorded too.
  push(fake, note('item/autoApprovalReview/completed', { threadId: 'th-1', review: { status: 'approved', riskLevel: 'low', rationale: 'benign' }, action: { type: 'command', command: "/bin/zsh -lc 'echo hi > ~/x'" } }))
  await until(fake, async () => (fake.disk.a1?.digest as string[]).length === 5, 'review digest')
  expect(fake.disk.a1?.digest).toEqual([
    'approval: $ touch /x -> approved by user (once)',
    'approval: file change -> declined by user',
    'approval: $ ls -> approved by user (session)',
    'approval: $ touch /x -> approved by user (always: rule touch /x)',
    'approval: $ echo hi > ~/x -> auto-reviewer approved, low risk: benign',
  ])
  done(fake)
})

test('permissions: auto by default, yolo forces full access and refuses a contradicting sandbox', () => {
  const settings = { codexPath: 'c', nodePath: 'n', defaultEffort: 'high', defaultSandbox: 'workspace-write' as const, defaultApprovals: 'auto' as const }
  const defaults = effectiveDefaults(settings, {})
  expect(defaults).toEqual({ effort: 'high', sandbox: 'workspace-write', approvals: 'auto' })
  expect(permissionsFor({}, defaults)).toEqual({ sandbox: 'workspace-write', approvals: 'auto' })
  expect(permissionsFor({ approvals: 'yolo' }, defaults)).toEqual({ sandbox: 'full-access', approvals: 'yolo' })
  expect(() => permissionsFor({ approvals: 'yolo', sandbox: 'read-only' }, defaults)).toThrow('contradicts')
  expect(permissionsFor({ sandbox: 'read-only' }, effectiveDefaults(settings, { approvals: 'yolo' }))).toEqual({ sandbox: 'read-only', approvals: 'never' })
  expect(permissionsFor({}, effectiveDefaults(settings, { approvals: 'yolo' }))).toEqual({ sandbox: 'full-access', approvals: 'yolo' })
  expect(() => permissionsFor({ approvals: 'sometimes' }, defaults)).toThrow('approvals must be one of')
  expect(configDirs('/work/app/src', '/work')).toEqual(['/work/app/src', '/work/app', '/work'])
  expect(configDirs('/elsewhere', '/work')).toEqual(['/elsewhere', '/'])
  expect(approvalOptions('item/fileChange/requestApproval', { proposedExecpolicyAmendment: ['x'] })).not.toContain('Allow always')
  expect(approvalAnswer('item/fileChange/requestApproval', {}, { kind: 'always' })).toEqual({ result: { decision: 'acceptForSession' } })
})

test('Windows paths: config dirs split at \\ and end at the drive; commands drop the PowerShell wrapper', () => {
  expect(configDirs('X:\\src\\app\\lib\\', 'X:\\src')).toEqual(['X:\\src\\app\\lib', 'X:\\src\\app', 'X:\\src'])
  expect(configDirs('X:\\elsewhere', 'X:\\src\\')).toEqual(['X:\\elsewhere', 'X:'])
  expect(configDirs('X:\\', 'Y:\\')).toEqual(['X:'])
  expect(configDirs('/', '/')).toEqual(['/'])
  // As Codex 0.153 on Windows reports them.
  const pwsh = '"C:\\\\Program Files\\\\PowerShell\\\\7\\\\pwsh.exe" -NoProfile -Command'
  expect(shortCommand(`${pwsh} Get-Location`)).toBe('Get-Location')
  expect(shortCommand(`${pwsh} 'Get-ChildItem -Name -Filter "*.mjs"'`)).toBe('Get-ChildItem -Name -Filter "*.mjs"')
  expect(shortCommand(`${pwsh} "Write-Output 'it''s a \\"test\\"'"`)).toBe(`Write-Output 'it''s a "test"'`)
  // As Codex 0.161 on Windows reports them, verbatim: the script quoted POSIX-style, '…' and "…" by turns.
  const pwsh161 = String.raw`"C:\\Program Files\\PowerShell\\7\\pwsh.exe" -Command`
  expect(shortCommand(String.raw`${pwsh161} '$files = Get-ChildItem -Name -Filter '"'*.mjs'; \"count: "'$($files.Count)"'`)).toBe(
    `$files = Get-ChildItem -Name -Filter '*.mjs'; "count: $($files.Count)"`,
  )
  expect(shortCommand(String.raw`${pwsh161} '$env:PYTHONIOENCODING='"'utf-8'; Write-Output "'$env:PYTHONIOENCODING'`)).toBe(
    `$env:PYTHONIOENCODING='utf-8'; Write-Output $env:PYTHONIOENCODING`,
  )
  expect(shortCommand(String.raw`${pwsh161} "Write-Output 'it''s'"`)).toBe("Write-Output 'it''s'")
  expect(shortCommand("/bin/zsh -lc 'echo '\\''hi'\\'''")).toBe("echo 'hi'")
  expect(shortCommand("echo 'unclosed")).toBe("echo 'unclosed")
  expect(shortCommand('C:\\WINDOWS\\System32\\WindowsPowerShell\\v1.0\\powershell.exe -Command Get-Date')).toBe('Get-Date')
  expect(shortCommand("/bin/bash -lc 'ls -la'")).toBe('ls -la')
  expect(shortCommand('git log --grep pwsh -Command x')).toBe('git log --grep pwsh -Command x')
  expect(bridgeTarget('/tmp/cxb-501/k/s', '/rpc')).toEqual({ url: 'http://codex/rpc', socketPath: '/tmp/cxb-501/k/s' })
  expect(bridgeTarget('http://127.0.0.1:5000/s3cret', '/rpc')).toEqual({ url: 'http://127.0.0.1:5000/s3cret/rpc' })
})

test("Windows bridge: requests go to the daemon's loopback URL under its secret, and codex-msg gets that URL", { timeoutMs: 20_000 }, async ($, on) => {
  const fake = fakeBridge(on)
  await $.session.start({ cwd: '/work', surface: 'terminal', isInteractive: true })
  push(fake, { type: 'ready', socket: 'http://127.0.0.1:5000/s3cret', reattached: false, active: {} })
  const agent = await spawn($, fake, 'x')
  expect(fake.targets.length).toBeGreaterThan(0)
  for (const target of fake.targets) expect(target).toMatch(/^ http:\/\/127\.0\.0\.1:5000\/s3cret\/(rpc|wait|roster|registry\/(read|write))$/)
  const started = fake.rpcs.find(rpc => rpc.method === 'thread/start')?.params as { config: { mcp_servers: Record<string, { args: string[] }> } }
  expect(started.config.mcp_servers.claude_agents?.args.slice(1)).toEqual(['http://127.0.0.1:5000/s3cret', String(agent.msgKey)])
  done(fake)
})

test('the agent listing: sol is the default, luna for searches and easy work, astra and terra only when asked', () => {
  const defaults = effectiveDefaults({ codexPath: 'c', nodePath: 'n', defaultEffort: undefined, defaultSandbox: 'workspace-write', defaultApprovals: 'auto' }, {})
  expect(agentDescription('sol', defaults)).toContain('Default')
  expect(agentDescription('sol', defaults)).toContain('the newest Sol model, effort high.')
  expect(agentDescription('luna', defaults)).toContain('searches')
  for (const alias of ['astra', 'terra']) expect(agentDescription(alias, defaults)).toContain('ONLY when the user explicitly asks')
  for (const alias of ['luna', 'sol', 'astra', 'terra']) {
    const description = agentDescription(alias, defaults)
    expect(description).toContain(`the newest ${alias[0]?.toUpperCase()}${alias.slice(1)} model`)
    expect(description).not.toMatch(/gpt-|\b\d+(?:\.\d+)*\b/)
  }
})

test('only the four aliases are Codex agent types; Object.prototype keys are not', () => {
  for (const alias of ['luna', 'sol', 'astra', 'terra']) expect(aliasOfType(`codex:${alias}`)).toBe(alias)
  for (const type of ['codex:constructor', 'codex:toString', 'codex:__proto__', 'codex:nobody', 'general-purpose']) expect(aliasOfType(type)).toBeUndefined()
})

test('each alias selects the newest numeric version of its family in any list order; with none the error says to update', () => {
  const old = new Map(['gpt-5.5-luna', 'gpt-6-astra', 'gpt-5.6-sol', 'gpt-5.6-terra', 'gpt-5.6-luna'].map(id => [id, EFFORTS]))
  expect(['luna', 'sol', 'astra', 'terra'].map(alias => modelFor(old, alias))).toEqual(['gpt-5.6-luna', 'gpt-5.6-sol', 'gpt-6-astra', 'gpt-5.6-terra'])
  for (const ids of [
    ['gpt-6-sol', 'gpt-6.1-sol', 'gpt-5.6-sol'],
    ['gpt-6.1-sol', 'gpt-5.6-sol', 'gpt-6-sol'],
  ]) expect(modelFor(new Map(ids.map(id => [id, EFFORTS])), 'sol')).toBe('gpt-6.1-sol')
  for (const alias of ['luna', 'sol', 'astra', 'terra']) {
    for (const versions of [['6.1', '7', '5.6', '6'], ['7', '6', '6.1', '5.6'], ['5.6', '6', '7', '6.1']]) {
      const models = new Map(versions.map(version => [`gpt-${version}-${alias}`, EFFORTS]))
      models.set('gpt-99-other', EFFORTS)
      models.set(`gpt-99-${alias}-preview`, EFFORTS)
      expect(modelFor(models, alias)).toBe(`gpt-7-${alias}`)
    }
  }
  // Numeric components, not lexical order or a decimal number.
  expect(modelFor(new Map(['gpt-9-sol', 'gpt-10-sol'].map(id => [id, EFFORTS])), 'sol')).toBe('gpt-10-sol')
  expect(modelFor(new Map(['gpt-6.9-sol', 'gpt-6.10-sol'].map(id => [id, EFFORTS])), 'sol')).toBe('gpt-6.10-sol')
  expect(modelFor(new Map(['gpt-6.1-sol', 'gpt-6.1.2-sol'].map(id => [id, EFFORTS])), 'sol')).toBe('gpt-6.1.2-sol')
  // No family at all: the fallback id, which modelEffortError refuses with the update advice.
  const none = new Map([['gpt-5.5', EFFORTS]])
  expect(modelFor(none, 'luna')).toBe('gpt-6-luna')
  expect(modelFor(new Map(), 'sol')).toBe('gpt-6.1-sol')
  expect(modelEffortError(none, 'gpt-6-luna', 'max')).toContain(UPDATE_HINT)
  expect(modelEffortError(none, 'some-model', 'max')).not.toContain(UPDATE_HINT)
  expect(aliasOf('gpt-5.6-luna')).toBe('luna')
  expect(aliasOf('gpt-6.1-sol')).toBe('sol')
  expect(aliasOf('gpt-7-sol')).toBe('sol')
  expect(aliasOf('o3')).toBe('o3')
})

test('a spawn runs the newest listed family model without a pinned-model warning and shows its real id', { timeoutMs: 20_000 }, async ($, on) => {
  const fake = fakeBridge(on)
  fake.models = [
    ['gpt-6-luna', EFFORTS], ['gpt-5.6-luna', EFFORTS], ['gpt-7-luna', EFFORTS],
    ['gpt-6.1-sol', [...EFFORTS, 'ultra']], ['gpt-7-sol', [...EFFORTS, 'ultra']], ['gpt-6-sol', EFFORTS],
  ]
  await start($, fake)
  const first = await spawn($, fake, 'x')
  await spawn($, fake, 'y', { subagentType: 'codex:sol' })
  expect(fake.rpcs.filter(rpc => rpc.method === 'thread/start').map(rpc => rpc.params.model)).toEqual(['gpt-7-luna', 'gpt-7-sol'])
  expect(fake.rpcs.filter(rpc => rpc.method === 'turn/start').map(rpc => rpc.params.model)).toEqual(['gpt-7-luna', 'gpt-7-sol'])
  expect(first.model).toBe('gpt-7-luna')
  const warnings = fake.shown.filter(line => line.includes(UPDATE_HINT))
  expect(warnings).toEqual([])
  expect(String((await $.tool.call({ tool: 'mcp__codex__codex_list' } as never)).result)).toContain('[gpt-7-luna/max,')
  expect(String(fake.registeredAgents[1]?.description)).toContain('the newest Sol model')
  done(fake)
})

test('a spawn runs the newest available model even when only older family versions are listed, without a warning', { timeoutMs: 20_000 }, async ($, on) => {
  const fake = fakeBridge(on)
  fake.models = [['gpt-5.5-luna', EFFORTS], ['gpt-5.6-luna', EFFORTS]]
  await start($, fake)
  const agent = await spawn($, fake, 'x')
  expect(agent.model).toBe('gpt-5.6-luna')
  expect(fake.shown.filter(line => line.includes(UPDATE_HINT))).toEqual([])
  done(fake)
})

test("a relay driving the previous build's daemon tells the person once that the update waits for its running turns", { timeoutMs: 20_000 }, async ($, on) => {
  const fake = fakeBridge(on)
  await start($, fake, { oldBuild: { build: 'abcd1234', turns: 2 } })
  await spawn($, fake, 'x')
  expect(fake.shown.filter(line => line.includes('Codex plugin updated'))).toEqual([oldBuildNotice(2)])
  expect(oldBuildNotice(2)).toContain('for the 2 Codex turn(s) running now')
  done(fake)
})

test('a relay on the same build shows no update notice', { timeoutMs: 20_000 }, async ($, on) => {
  const fake = fakeBridge(on)
  await start($, fake)
  await spawn($, fake, 'x')
  expect(fake.shown.filter(line => line.includes('Codex plugin updated'))).toEqual([])
  done(fake)
})

test('a spawn whose alias has no model of its family on this Codex CLI is refused with the update advice', { timeoutMs: 20_000 }, async ($, on) => {
  const fake = fakeBridge(on)
  fake.models = [['gpt-5.5', EFFORTS]]
  await start($, fake)
  const refused = await $.agent.spawn(spawnInput('x'))
  expect(refused.deny).toContain('Unknown Codex model "gpt-6-luna"')
  expect(refused.deny).toContain(UPDATE_HINT)
  expect(fake.spawned).toEqual([])
  expect(fake.rpcs.filter(rpc => rpc.method === 'thread/start')).toEqual([])
  done(fake)
})

test('project config: header lines > .claude/codex.json (nearest up to the root) > userConfig', { timeoutMs: 20_000 }, async ($, on) => {
  const fake = fakeBridge(on, {}, { '/work/.claude/codex.json': JSON.stringify({ effort: 'medium', approvals: 'yolo' }) })
  await start($, fake)
  // Project defaults apply: medium, yolo (so full access).
  await spawn($, fake, 'x')
  expect(fake.rpcs.find(rpc => rpc.method === 'thread/start')?.params).toMatchObject({ model: 'gpt-6-luna', sandbox: 'danger-full-access', approvalPolicy: 'never' })
  expect(fake.rpcs.find(rpc => rpc.method === 'turn/start')?.params).toMatchObject({ effort: 'medium' })
  // Header lines win over the project.
  await spawn($, fake, 'effort: low\napprovals: ask\nsandbox: read-only\ny')
  expect(fake.rpcs.filter(rpc => rpc.method === 'thread/start')[1]?.params).toMatchObject({ sandbox: 'read-only', approvalPolicy: 'on-request', approvalsReviewer: 'user' })
  expect(fake.rpcs.filter(rpc => rpc.method === 'turn/start')[1]?.params).toMatchObject({ effort: 'low' })
  // A broken config is reported, not ignored.
  fake.files['/work/.claude/codex.json'] = '{"sandbox": "everything"}'
  const refused = await $.agent.spawn(spawnInput('z', { subagentType: 'codex:sol' }))
  expect(refused.deny).toContain('sandbox must be one of')
  done(fake)
})

test('effort: per-model built-ins (luna max, others high) under header > project > userConfig', { timeoutMs: 20_000 }, async ($, on) => {
  const fake = fakeBridge(on)
  fake.agentIds.push('a4')
  await start($, fake)
  const descriptions = fake.registeredAgents.map(spec => String(spec.description))
  expect(descriptions[0]).toMatch(/^For simple mechanical work and searches/)
  expect(descriptions[0]).toContain('the newest Luna model, effort max.')
  expect(descriptions[1]).toMatch(/^Default Codex agent for normal tasks/)
  expect(descriptions[1]).toContain('the newest Sol model, effort high.')
  expect(descriptions[2]).toMatch(/^Use ONLY when the user explicitly asks for astra/)
  expect(descriptions[3]).toMatch(/^Use ONLY when the user explicitly asks for terra/)
  // No effort set anywhere: each model's own.
  await spawn($, fake, 'x')
  await spawn($, fake, 'y', { subagentType: 'codex:sol' })
  const turns = () => fake.rpcs.filter(rpc => rpc.method === 'turn/start').map(rpc => rpc.params.effort)
  expect(turns()).toEqual(['max', 'high'])
  // A project effort applies to every model; the header still wins.
  fake.files['/work/.claude/codex.json'] = JSON.stringify({ effort: 'low' })
  await spawn($, fake, 'z')
  await spawn($, fake, 'effort: xhigh\nw')
  expect(turns().slice(2)).toEqual(['low', 'xhigh'])
  done(fake)
})

test('effort: a userConfig defaultEffort replaces the per-model built-ins, below the project', { options: { defaultEffort: 'medium' }, timeoutMs: 20_000 }, async ($, on) => {
  const fake = fakeBridge(on)
  await start($, fake)
  expect(String(fake.registeredAgents[0]?.description)).toContain('the newest Luna model, effort medium.')
  await spawn($, fake, 'x')
  fake.files['/work/.claude/codex.json'] = JSON.stringify({ effort: 'low' })
  await spawn($, fake, 'y')
  expect(fake.rpcs.filter(rpc => rpc.method === 'turn/start').map(rpc => rpc.params.effort)).toEqual(['medium', 'low'])
  const settings = { codexPath: 'c', nodePath: 'n', defaultEffort: undefined, defaultSandbox: 'workspace-write' as const, defaultApprovals: 'auto' as const }
  const builtIn = effectiveDefaults(settings, {})
  expect(['luna', 'sol', 'astra', 'terra'].map(alias => effortFor(builtIn, alias))).toEqual(['max', 'high', 'high', 'high'])
  expect(agentDescription('terra', builtIn)).toContain('the newest Terra model, effort high.')
  done(fake)
})

test('after a reload the registry comes back from the store and live turns reattach', async ($, on) => {
  const base = {
    threadId: 'th-old', model: 'gpt-6-luna', effort: 'low', sandbox: 'workspace-write', approvals: 'ask', cwd: '/work',
    currentTurnId: 'turn-9', lastTurnId: null, lastTurnStatus: null, lastMessage: '', activity: 'x', lastCommand: '',
    tokens: 0, error: null, digest: [], startedAt: 1, updatedAt: 1, turnStartedAt: 1, turnEndedAt: 0, sessionId: 'session-1',
  }
  const fake = fakeBridge(on, {
    agents: {
      aaa111: { ...base, id: 'aaa111', name: 'alive', status: 'running' },
      bbb222: { ...base, id: 'bbb222', name: 'lost', threadId: 'th-lost', status: 'running' },
    },
  })
  await start($, fake, { reattached: false, active: { 'th-old': 'turn-9' } })
  await until(fake, async () => (await agentsOf(fake)).bbb222?.status === 'interrupted', 'lost turn settled')
  const agents = await agentsOf(fake)
  expect(agents.aaa111).toMatchObject({ status: 'running', currentTurnId: 'turn-9' })
  expect(agents.bbb222?.error).toContain('lost')

  // A message to the lost agent resumes its thread first, then starts a turn.
  await send($, 'bbb222', 'continue')
  expect(fake.rpcs.map(rpc => rpc.method)).toEqual(['thread/resume', 'turn/start'])
  expect(fake.rpcs[0]?.params).toMatchObject({ threadId: 'th-lost', sandbox: 'workspace-write', approvalPolicy: 'on-request' })
  done(fake)
})

test("after a reload a turn that ended while no relay was attached still releases its thread on the daemon's connection", async ($, on) => {
  const fake = fakeBridge(on, {
    agents: {
      aaa111: {
        id: 'aaa111', name: 'alive', status: 'running', threadId: 'th-old', model: 'gpt-6-luna', effort: 'low', sandbox: 'workspace-write', approvals: 'ask', cwd: '/work',
        currentTurnId: 'turn-9', lastTurnId: null, lastTurnStatus: null, lastMessage: '', activity: 'x', lastCommand: '',
        tokens: 0, error: null, digest: [], startedAt: 1, updatedAt: 1, turnStartedAt: 1, turnEndedAt: 0, sessionId: 'session-1',
      },
    },
  })
  await start($, fake, { reattached: true, active: {} })
  push(fake, note('turn/completed', { threadId: 'th-old', turn: { id: 'turn-9', status: 'completed', items: [] } }))
  await until(fake, async () => releases(fake).length === 1, 'the release')
  expect(releases(fake)).toEqual([{ threadId: 'th-old' }])
  done(fake)
})

const savedAgent = (id: string, extra: Partial<CodexAgent> = {}): CodexAgent => ({
  id, name: `Saved ${id}`, description: 'saved work', threadId: `th-${id}`, model: 'gpt-6.1-sol',
  effort: 'high', sandbox: 'full-access', approvals: 'ask', cwd: '/work', status: 'running',
  currentTurnId: 'old-turn', lastTurnId: null, lastTurnStatus: null, lastMessage: 'previous result',
  activity: 'working', msgKey: `key-${id}`, outbox: [], tokens: 123, error: null, digest: [],
  startedAt: 1, updatedAt: 2, turnStartedAt: 1, turnEndedAt: 0, sessionId: 'old-session', ...extra,
})

test('tier: a job restored from disk after a restart resumes its thread with its saved tier', { timeoutMs: 20_000 }, async ($, on) => {
  const fake = fakeBridge(on, {}, {}, { a1: savedAgent('a1', { serviceTier: 'priority' }) }, LIST_NOW)
  fake.agentList.push({ id: 'a1', type: 'codex:sol', name: 'helper' })
  await start($, fake, { registry: 'http://127.0.0.1:5001/s3cret' })
  expect(String((await $.tool.call({ tool: 'mcp__codex__codex_list' } as never)).result)).toContain('[gpt-6.1-sol/high, full-access, approvals ask, tier priority] interrupted')
  expect(await send($, 'helper', 'go on')).toEqual({ isDelivered: true })
  expect(fake.rpcs.map(rpc => rpc.method)).toEqual(['thread/resume', 'turn/start'])
  expect(fake.rpcs[0]?.params).toMatchObject({ threadId: 'th-a1', serviceTier: 'priority' })
  expect(hasTier(fake.rpcs[1])).toBe(false)
  done(fake)
})

test('restart with an empty store restores native jobs from disk across session IDs, then resumes the real Codex thread before delivery', { timeoutMs: 20_000 }, async ($, on) => {
  const fake = fakeBridge(on, {}, {}, { a1: savedAgent('a1'), elsewhere: savedAgent('elsewhere') }, LIST_NOW)
  fake.agentList.push({ id: 'a1', type: 'codex:sol', name: 'helper' })
  // New relay, older daemon: persistence is served separately from Codex RPCs.
  await start($, fake, { registry: 'http://127.0.0.1:5001/s3cret' })
  const listed = String((await $.tool.call({ tool: 'mcp__codex__codex_list' } as never)).result)
  expect(listed).toContain('a1 Saved a1 [gpt-6.1-sol/high, full-access, approvals ask] interrupted')
  expect(listed).not.toContain('elsewhere')
  expect(fake.disk.elsewhere?.status).toBe('running')
  expect(fake.disk.a1?.sessionId).toBe('session-1')
  expect(fake.disk.a1?.turnEndedAt).toBe(LIST_NOW)
  expect(String((await $.tool.call({ tool: 'mcp__codex__codex_result', id: 'a1' } as never)).result)).toContain('previous result')
  expect(await send($, 'helper', 'continue the saved work')).toEqual({ isDelivered: true })
  expect(fake.rpcs.map(rpc => rpc.method)).toEqual(['thread/resume', 'turn/start'])
  expect(fake.rpcs[0]?.params).toMatchObject({ threadId: 'th-a1', model: 'gpt-6.1-sol', sandbox: 'danger-full-access', approvalPolicy: 'on-request' })
  expect('serviceTier' in (fake.rpcs[0]?.params ?? {})).toBe(false)
  expect(fake.rpcs[1]?.params).toMatchObject({ threadId: 'th-a1', input: [{ text: 'continue the saved work' }], sandboxPolicy: { type: 'dangerFullAccess' } })
  expect(fake.delivered).toEqual([{ to: 'helper', text: 'continue the saved work' }])
  expect(fake.targets.filter(target => target.includes('/registry/')).every(target => target.startsWith(' http://127.0.0.1:5001/'))).toBe(true)
  fake.waitQueue = [completed('turn-1', 'RESUMED RESULT')]
  expect((await awaitCall($, 'a1')).result).toBe('RESUMED RESULT')
  expect(await finalOf($, 'a1')).toBe('RESUMED RESULT')
  expect(fake.modelSteps).toBe(0)
  done(fake)
})

test('restored native jobs with missing records show failed, refuse SendMessage, and end the wrapper without repeated awaits', { timeoutMs: 20_000 }, async ($, on) => {
  const fake = fakeBridge(on, {}, {}, {}, LIST_NOW)
  await start($, fake)
  // Native agents may be restored after session.start, as after compaction.
  fake.agentList.push({ id: 'lost', type: 'codex:sol', name: 'helper' })
  const listed = String((await $.tool.call({ tool: 'mcp__codex__codex_list' } as never)).result)
  expect(listed).toContain('lost')
  expect(listed).toContain('] failed')
  expect(fake.disk.lost?.turnEndedAt).toBe(LIST_NOW)
  const result = String((await $.tool.call({ tool: 'mcp__codex__codex_result', id: 'lost' } as never)).result)
  expect(result).toContain('No saved Codex thread for agent lost')
  expect(await send($, 'helper', 'continue')).toMatchObject({ isDelivered: false, reason: 'No saved Codex thread for agent lost. Its job record is missing; start a new codex:* agent. Do not retry codex_await.' })
  expect(fake.delivered).toEqual([])
  expect((await awaitCall($, 'lost')).result).toContain('Codex failed: No saved Codex thread')
  expect(await finalOf($, 'lost')).toContain('Codex failed: No saved Codex thread')
  expect(fake.waits).toEqual([])
  expect(fake.rpcs).toEqual([])
  expect(fake.modelSteps).toBe(0)
  done(fake)
})

test('a persisted thread that Codex cannot resume fails before the Claude wrapper is restarted', { timeoutMs: 20_000 }, async ($, on) => {
  const fake = fakeBridge(on, {}, {}, { a1: savedAgent('a1') })
  fake.agentList.push({ id: 'a1', type: 'codex:sol' })
  await start($, fake)
  fake.rpcErrors['thread/resume'] = 'thread not found'
  expect(await send($, 'a1', 'continue')).toMatchObject({ isDelivered: false, reason: 'Codex did not take the message: thread not found' })
  expect(fake.rpcs.map(rpc => rpc.method)).toEqual(['thread/resume'])
  expect(fake.delivered).toEqual([])
  expect((await agentsOf(fake)).a1).toMatchObject({ status: 'failed', currentTurnId: null })
  expect(await finalOf($, 'a1')).toContain('thread not found')
  done(fake)
})

test('a native agent restored after bridge startup is still listed as interrupted and resumes its saved thread', { timeoutMs: 20_000 }, async ($, on) => {
  const fake = fakeBridge(on, {}, {}, { late: savedAgent('late') })
  await start($, fake)
  // Wait for startup before the engine restores its native agent rows.
  await $.tool.call({ tool: 'mcp__codex__codex_list' } as never)
  fake.agentList.push({ id: 'late', type: 'codex:sol' })
  expect(String((await $.tool.call({ tool: 'mcp__codex__codex_list' } as never)).result)).toContain('] interrupted')
  expect(await send($, 'late', 'continue')).toEqual({ isDelivered: true })
  expect(fake.rpcs.map(rpc => rpc.method)).toEqual(['thread/resume', 'turn/start'])
  done(fake)
})

test('a lazy bridge start migrates legacy records even when session.start did not fire', { timeoutMs: 20_000 }, async ($, on) => {
  const fake = fakeBridge(on, { agents: { a1: savedAgent('a1') } })
  fake.agentList.push({ id: 'a1', type: 'codex:sol' })
  push(fake, { type: 'ready', socket: '/tmp/cxb-test/s', reattached: false, active: {} })
  expect(await send($, 'a1', 'continue')).toEqual({ isDelivered: true })
  expect(fake.disk.a1?.threadId).toBe('th-a1')
  expect(fake.rpcs.map(rpc => rpc.method)).toEqual(['thread/resume', 'turn/start'])
  done(fake)
})

test('an HTTP wait timeout does not lose a long-running Codex turn', { timeoutMs: 20_000 }, async ($, on) => {
  const fake = fakeBridge(on)
  await start($, fake)
  await spawn($, fake)
  fake.waitQueue = [
    { error: { message: '$.http.fetch aborted: no complete answer within 30000ms' } },
    { status: 'timeout' },
    completed('turn-1', 'LONG TURN DONE'),
  ]
  expect((await awaitCall($, 'a1')).result).toBe('LONG TURN DONE')
  expect(fake.waits.map(wait => wait.timeoutMs)).toEqual([20_000, 20_000, 20_000, 1])
  expect((await agentsOf(fake)).a1).toMatchObject({ status: 'idle', lastTurnStatus: 'completed', error: null })
  done(fake)
})

test('a refused message does not discard a still-running turn or prevent TaskStop', { timeoutMs: 20_000 }, async ($, on) => {
  const fake = fakeBridge(on)
  await start($, fake)
  await spawn($, fake)
  fake.rpcErrors['turn/steer'] = 'steer refused'
  fake.rpcErrors['turn/start'] = 'thread busy'
  expect(await send($, 'a1', 'continue')).toMatchObject({ isDelivered: false })
  expect((await agentsOf(fake)).a1).toMatchObject({ status: 'running', currentTurnId: 'turn-1' })
  expect(fake.delivered).toEqual([])
  await $.turn.complete({ answer: '', durationMs: 5, isAborted: true, turnId: 't-a1', agentId: 'a1', reason: 'aborted' })
  expect(fake.rpcs.find(rpc => rpc.method === 'turn/interrupt')?.params).toMatchObject({ threadId: 'th-1', turnId: 'turn-1' })
  done(fake)
})

type Node = string | { type: string; props?: Record<string, unknown>; children?: Node[] }

/** The drawn tree as the lines it shows: a column Box stacks its children, a Text runs them on. */
function linesOf(node: Node): string {
  if (typeof node === 'string') return node
  const parts = (node.children ?? []).map(linesOf)
  return node.type === 'Box' && node.props?.flexDirection === 'column' ? parts.join('\n') : parts.join('')
}

/** The color of the row's bullet. */
function dotColor(node: Node): unknown {
  if (typeof node === 'string') return undefined
  if (node.type === 'Text' && node.children?.[0] === '●') return node.props?.color
  for (const child of node.children ?? []) {
    const color = dotColor(child)
    if (color !== undefined) return color
  }
  return undefined
}

test("codex rows are one header and one result line; the result text stays the model's", { timeoutMs: 20_000 }, async ($, on) => {
  const fake = fakeBridge(on)
  await start($, fake)
  const row = (tool: string, input: Record<string, unknown>, output: unknown, flags: Record<string, boolean> = {}) => ({
    component: 'ToolUse' as const,
    requestId: `tu-${tool}`,
    props: { tool_use_id: `tu-${tool}`, tool: `mcp__codex__${tool}`, input, isRunning: false, isErrored: false, isInterrupted: false, output, ...flags },
  })
  for (const surface of ['terminal', 'desktop'] as const) {
    const running = await $.ui.mount({ plugin: 'codex', surface, ...row('codex_await', {}, undefined, { isRunning: true }) })
    expect(linesOf((await running.drawn()) as Node)).toBe('● Codex(await)')
    await running.unmount()

    // The result block under the row draws nothing.
    const result = await $.ui.mount({
      plugin: 'codex',
      surface,
      component: 'ToolResult',
      requestId: 'tu-codex_list',
      props: { tool_use_id: 'tu-codex_list', tool: 'mcp__codex__codex_list', output: 'x', isErrored: false },
    })
    expect(linesOf((await result.drawn()) as Node)).toBe('')
    await result.unmount()

    const cases: [string, Record<string, unknown>, string, string][] = [
      ['codex_list', {}, 'abc w1 [gpt-6-luna/low, workspace-write, approvals auto] running 3s: thinking\ndef w2 [gpt-6-luna/low, workspace-write, approvals auto] idle, ran 9s, finished 2m ago: completed', 'Codex(list)\n  ⎿  2 agents · 1 running'],
      ['codex_result', { id: 'w1' }, 'abc w1 [gpt-6-luna/low, workspace-write, approvals auto] idle, ran 9s, finished 2m ago: completed\nFinal message:\nDONE BANANA\nmore', 'Codex(result w1)\n  ⎿  done · DONE BANANA'],
      ['codex_await', {}, 'DONE BANANA\nmore', 'Codex(await)\n  ⎿  done · DONE BANANA'],
      ['codex_await', {}, 'Codex is still running: a1 luna [...] running', 'Codex(await)\n  ⎿  still running'],
    ]
    for (const [tool, input, output, expected] of cases) {
      const ui = await $.ui.mount({ plugin: 'codex', surface, ...row(tool, input, output) })
      expect(linesOf((await ui.drawn()) as Node)).toBe(`● ${expected}`)
      await ui.unmount()
    }

    // An errored call: a red dot and the reason's first line.
    const failed = await $.ui.mount({ plugin: 'codex', surface, ...row('codex_result', { id: 'nope' }, 'No Codex agent "nope". codex_list shows them.', { isErrored: true }) })
    expect(linesOf((await failed.drawn()) as Node)).toBe('● Codex(result nope)\n  ⎿  failed: No Codex agent "nope". codex_list shows them.')
    expect(dotColor((await failed.drawn()) as Node)).toBe('error')
    await failed.unmount()
  }
  done(fake)
})

test('codex_list and codex_result read the jobs', { timeoutMs: 20_000 }, async ($, on) => {
  const fake = fakeBridge(on)
  await start($, fake)
  expect(String((await $.tool.call({ tool: 'mcp__codex__codex_list' } as never)).result)).toContain('subagent_type codex:luna')
  await spawn($, fake, 'sleep 20', { name: 'sleeper' })
  expect(String((await $.tool.call({ tool: 'mcp__codex__codex_list' } as never)).result)).toMatch(/^a1 sleeper \[gpt-6-luna\/max, workspace-write, approvals auto\] running/)
  push(fake, note('turn/completed', { threadId: 'th-1', turn: { id: 'turn-1', status: 'completed', items: [{ type: 'agentMessage', text: 'ALL GREEN', phase: 'final_answer' }] } }))
  await until(fake, async () => (await agentsOf(fake)).a1?.status === 'idle', 'idle')
  expect(String((await $.tool.call({ tool: 'mcp__codex__codex_result', id: 'sleeper' } as never)).result)).toContain('Final message:\nALL GREEN')
  done(fake)
})

const CAPACITY = 'Selected model is at capacity. Please try a different model.'
const finished = (text: string) => note('turn/completed', { threadId: 'th-1', turn: { id: 'turn-1', status: 'completed', items: [{ type: 'agentMessage', text, phase: 'final_answer' }] } })

test('a model-capacity error is a warning: the job runs on to its real end', { timeoutMs: 20_000 }, async ($, on) => {
  const fake = fakeBridge(on)
  await start($, fake)
  await spawn($, fake)
  push(fake, note('error', { threadId: 'th-1', turnId: 'turn-1', willRetry: false, error: { message: CAPACITY } }))
  push(fake, note('item/started', { threadId: 'th-1', turnId: 'turn-1', item: { type: 'commandExecution', command: 'blender -b' } }))
  await until(fake, async () => fake.disk.a1?.warning === CAPACITY, 'the warning')
  expect(fake.disk.a1).toMatchObject({ status: 'running', error: null })
  expect(String((await $.tool.call({ tool: 'mcp__codex__codex_list' } as never)).result)).toContain(`running 0s, 0 tok: $ blender -b (warning: ${CAPACITY})`)
  expect((await step($, 'a1')).chunks[0]).toMatchObject({ kind: 'tool', name: 'mcp__codex__codex_await' })
  push(fake, finished('DONE'))
  await until(fake, async () => (await agentsOf(fake)).a1?.status === 'idle', 'idle')
  expect(await finalOf($, 'a1', 1)).toBe('DONE')
  done(fake)
})

test('a failed compaction, even a reported failed turn, does not end a job whose thread works on', { timeoutMs: 20_000 }, async ($, on) => {
  const fake = fakeBridge(on)
  await start($, fake)
  await spawn($, fake)
  const compact = `Error running remote compact task: ${CAPACITY}`
  push(fake, note('error', { threadId: 'th-1', turnId: 'turn-1', willRetry: false, error: { message: compact } }))
  push(fake, note('item/completed', { threadId: 'th-1', turnId: 'turn-1', item: { type: 'agentMessage', text: 'compaction failed, going on', phase: 'commentary' } }))
  await until(fake, async () => fake.disk.a1?.warning === compact, 'the warning')
  expect(fake.disk.a1).toMatchObject({ status: 'running', error: null })
  // Liveness: work after a reported failure (at capacity: the job waits to retry) revives the job.
  push(fake, note('turn/completed', { threadId: 'th-1', turn: { id: 'turn-1', status: 'failed', error: { message: compact }, items: [] } }))
  await until(fake, async () => (await agentsOf(fake)).a1?.status === 'starting', 'waiting to retry')
  push(fake, note('item/started', { threadId: 'th-1', turnId: 'turn-1', item: { type: 'commandExecution', command: 'blender -b' } }))
  await until(fake, async () => (await agentsOf(fake)).a1?.status === 'running', 'running again')
  expect(fake.disk.a1).toMatchObject({ currentTurnId: 'turn-1', error: null, warning: `Codex kept working after its turn was reported failed: ${compact}` })
  push(fake, finished('DONE'))
  await until(fake, async () => (await agentsOf(fake)).a1?.status === 'idle', 'idle')
  expect(await finalOf($, 'a1')).toBe('DONE')
  expect(fake.rpcs.filter(rpc => rpc.method === 'turn/start')).toHaveLength(1)
  done(fake)
})

const atCapacity = (id: string, error: Record<string, unknown> = { message: CAPACITY }) => ({ status: 'completed', turn: { id, status: 'failed', error, items: [] } })

/** One codex_await poll of a1 from `ms` on: the wrapper's polls drive a due capacity retry. */
async function pollAt($: Engine, fake: Fake, ms: number): Promise<string> {
  // The fake relay's hook has a budget per piece: a line for no job every 30 s keeps it alive over a long wait.
  while (fake.clock.now() + 30_000 < ms) {
    push(fake, note('thread/tokenUsage/updated', { threadId: 'no-job' }))
    await fake.clock.advance(30_000)
  }
  await fake.clock.set(ms)
  const poll = awaitCall($, 'a1')
  await fake.clock.advance(5_000)
  return String((await poll).result)
}

test('a turn that failed at capacity is retried with "continue" after 30 s, 1, 2 and 4 min; when the fourth retry fails too the job fails with why', { timeoutMs: 90_000 }, async ($, on) => {
  const fake = fakeBridge(on)
  await start($, fake)
  await spawn($, fake)
  push(fake, note('turn/completed', { threadId: 'th-1', turn: { id: 'turn-1', status: 'failed', error: { message: CAPACITY, codexErrorInfo: 'serverOverloaded' }, items: [] } }))
  await until(fake, async () => (await agentsOf(fake)).a1?.status === 'starting', 'waiting to retry')
  expect(fake.disk.a1).toMatchObject({ currentTurnId: null, lastTurnId: 'turn-1', digest: ['capacity: retry 1 of 4 with continue in 30 s'] })

  for (const [n, wait] of [30_000, 60_000, 120_000, 240_000].entries()) {
    expect(fake.disk.a1).toMatchObject({ status: 'starting', capacityRetries: n, warning: `capacity: retrying with "continue" in ${wait / 1000} s` })
    const due = fake.disk.a1?.capacityRetryAt as number
    // Nothing is retried before the wait is up.
    expect(await pollAt($, fake, due - 6_000)).toContain('still')
    expect(startTexts(fake)).toHaveLength(n + 1)
    // Then one turn on the same thread, with "continue", never the original prompt, which fails at capacity again.
    fake.waitQueue = [atCapacity(`turn-${n + 2}`)]
    await pollAt($, fake, due)
    expect(startTexts(fake)).toHaveLength(n + 2)
  }
  expect(startTexts(fake)).toEqual(['sleep 20', 'continue', 'continue', 'continue', 'continue'])
  expect(fake.rpcs.filter(rpc => rpc.method === 'turn/start').every(rpc => rpc.params.threadId === 'th-1')).toBe(true)
  const reason = `${CAPACITY} (still at capacity after 4 retries with "continue")`
  expect((await agentsOf(fake)).a1).toMatchObject({ status: 'failed', error: reason, capacityRetries: 4 })
  expect(await finalOf($, 'a1')).toBe(`Codex failed: ${reason}`)

  // TaskStop while a job waits for its retry: no retry follows.
  await spawn($, fake, 'y')
  push(fake, note('turn/completed', { threadId: 'th-2', turn: { id: 'turn-6', status: 'failed', error: { message: CAPACITY }, items: [] } }))
  await until(fake, async () => (await agentsOf(fake)).a2?.status === 'starting', 'a2 waiting to retry')
  await $.turn.complete({ answer: '', durationMs: 5, isAborted: true, turnId: 't-a2', agentId: 'a2', reason: 'aborted' })
  await until(fake, async () => releases(fake).some(release => release.threadId === 'th-2'), 'the release')
  for (let i = 0; i < 7; i += 1) await fake.clock.advance(5_000)
  expect(String(await awaitCall($, 'a2').then(ran => ran.result))).toContain('Codex turn interrupted')
  expect(startTexts(fake)).toHaveLength(6)
  done(fake)
})

test('capacity is read from codexErrorInfo, from 503 and 529 statuses, and from the error notification when the turn error is generic', () => {
  const agent = { warning: null } as unknown as CodexAgent
  const failed = (error: Record<string, unknown>) => ({ id: 't', status: 'failed', error })
  expect(isCapacityFailure(agent, failed({ message: 'stream error', codexErrorInfo: { responseTooManyFailedAttempts: { httpStatusCode: 503 } } }))).toBe(true)
  expect(isCapacityFailure(agent, failed({ message: 'unexpected status 503 Service Unavailable' }))).toBe(true)
  expect(isCapacityFailure(agent, failed({ message: 'unexpected status 529' }))).toBe(true)
  expect(isCapacityFailure({ warning: `${CAPACITY} (retrying)` } as unknown as CodexAgent, failed({ message: 'the turn failed' }))).toBe(true)
  expect(isCapacityFailure(agent, failed({ message: 'stream error', codexErrorInfo: { responseTooManyFailedAttempts: { httpStatusCode: 401 } } }))).toBe(false)
  expect(isCapacityFailure(agent, failed({ message: 'sandbox denied' }))).toBe(false)
  expect(isCapacityFailure({ warning: CAPACITY } as unknown as CodexAgent, { id: 't', status: 'completed', error: null })).toBe(false)
})

test('a capacity retry whose start throws is scheduled again, not failed; a normal end starts the count over', { timeoutMs: 20_000 }, async ($, on) => {
  const fake = fakeBridge(on)
  await start($, fake)
  await spawn($, fake)
  // Capacity only in the error notification; the turn's own error is generic.
  push(fake, note('error', { threadId: 'th-1', turnId: 'turn-1', willRetry: false, error: { message: CAPACITY } }))
  push(fake, note('turn/completed', { threadId: 'th-1', turn: { id: 'turn-1', status: 'failed', error: { message: 'stream disconnected' }, items: [] } }))
  await until(fake, async () => (await agentsOf(fake)).a1?.status === 'starting', 'waiting to retry')
  fake.rpcErrors['turn/start'] = 'thread busy'
  expect(await pollAt($, fake, fake.disk.a1?.capacityRetryAt as number)).toContain('still')
  expect(fake.disk.a1).toMatchObject({ status: 'starting', capacityRetries: 1 })
  expect(String(fake.disk.a1?.warning)).toContain('capacity: the retry did not start (thread busy); retrying in 60 s')

  fake.waitQueue = [completed('turn-2', 'DONE')]
  expect(await pollAt($, fake, fake.disk.a1?.capacityRetryAt as number)).toBe('DONE')
  // The refused start, then the one that ran.
  expect(startTexts(fake)).toEqual(['sleep 20', 'continue', 'continue'])
  expect(fake.disk.a1).toMatchObject({ status: 'idle', capacityRetries: 0 })
  done(fake)
})

test('tier: a capacity retry runs on the thread still loaded, so its continue inherits the tier; after a Codex restart the next turn resumes with it', { timeoutMs: 20_000 }, async ($, on) => {
  const fake = fakeBridge(on)
  await start($, fake)
  await spawn($, fake, 'tier: priority\nx')
  push(fake, note('turn/completed', { threadId: 'th-1', turn: { id: 'turn-1', status: 'failed', error: { message: CAPACITY }, items: [] } }))
  await until(fake, async () => (await agentsOf(fake)).a1?.status === 'starting', 'waiting to retry')
  // The job waits live, so its turn end does not release the thread: the retry needs no thread/resume.
  for (let i = 0; i < 5; i += 1) await fake.clock.settle()
  expect(releases(fake)).toEqual([])
  const before = fake.rpcs.length
  fake.waitQueue = [completed('turn-2', 'DONE')]
  expect(await pollAt($, fake, fake.disk.a1?.capacityRetryAt as number)).toBe('DONE')
  expect(fake.rpcs.slice(before).map(rpc => rpc.method).filter(method => method === 'thread/resume' || method === 'turn/start')).toEqual(['turn/start'])
  expect(startTexts(fake)).toEqual(['x', 'continue'])
  expect(hasTier(fake.rpcs.filter(rpc => rpc.method === 'turn/start')[1])).toBe(false)

  // A new Codex process while a retry waits loses the thread and ends the job interrupted: the next turn resumes the thread with the tier.
  await spawn($, fake, 'tier: priority\ny')
  push(fake, note('turn/completed', { threadId: 'th-2', turn: { id: 'turn-3', status: 'failed', error: { message: CAPACITY }, items: [] } }))
  await until(fake, async () => (await agentsOf(fake)).a2?.status === 'starting', 'a2 waiting to retry')
  await stopRelay(fake)
  push(fake, { type: 'ready', socket: '/tmp/cxb-test/s', reattached: false, active: {} })
  await $.tool.call({ tool: 'mcp__codex__codex_list' } as never)
  await until(fake, async () => (await agentsOf(fake)).a2?.status === 'interrupted', 'interrupted by the restart')
  const resumedAt = fake.rpcs.length
  expect(await send($, 'a2', 'go on')).toEqual({ isDelivered: true })
  expect(fake.rpcs.slice(resumedAt).map(rpc => rpc.method)).toEqual(['thread/resume', 'turn/start'])
  expect(fake.rpcs[resumedAt]?.params).toMatchObject({ threadId: 'th-2', serviceTier: 'priority' })
  done(fake)
})

test('a capacity failure of a turn Codex started itself is retried, not left starting', { timeoutMs: 20_000 }, async ($, on) => {
  const fake = fakeBridge(on)
  await start($, fake)
  await spawn($, fake)
  push(fake, note('turn/started', { threadId: 'th-1', turn: { id: 'turn-x' } }))
  push(fake, note('turn/completed', { threadId: 'th-1', turn: { id: 'turn-x', status: 'failed', error: { message: CAPACITY }, items: [] } }))
  await until(fake, async () => (await agentsOf(fake)).a1?.status === 'starting', 'waiting to retry')
  expect(fake.disk.a1?.lastTurnId).toBe('turn-x')
  fake.waitQueue = [completed('turn-2', 'DONE')]
  expect(await pollAt($, fake, fake.disk.a1?.capacityRetryAt as number)).toBe('DONE')
  expect(startTexts(fake)).toEqual(['sleep 20', 'continue'])
  done(fake)
})

const LIST_NOW = 3_600_000
const LIST_CUTOFF = LIST_NOW - 30 * 60_000
const listAgent = (id: string, extra: Partial<CodexAgent> = {}): CodexAgent => savedAgent(id, {
  sessionId: 'session-1', status: 'idle', currentTurnId: null, lastTurnStatus: 'completed',
  lastMessage: 'OLD RESULT', turnEndedAt: LIST_NOW, ...extra,
})

const HIDDEN_NOTICE = 'older finished jobs hidden; codex_list with all: true lists them. codex_result and SendMessage still reach any of them.'

test('codex_list defaults to active and recently finished jobs of this session', () => {
  const agents = [
    listAgent('starting', { status: 'starting', turnEndedAt: 0 }),
    listAgent('running', { status: 'running', turnEndedAt: 1 }),
    listAgent('completed'),
    listAgent('failed', { status: 'failed', lastTurnStatus: 'failed' }),
    listAgent('interrupted', { status: 'interrupted', lastTurnStatus: 'interrupted' }),
    listAgent('old-completed', { turnEndedAt: 1 }),
    listAgent('old-failed', { status: 'failed', turnEndedAt: 1 }),
    listAgent('old-interrupted', { status: 'interrupted', turnEndedAt: 1 }),
    listAgent('elsewhere', { sessionId: 'session-0' }),
  ]
  const listed = listText(agents, 'session-1', LIST_NOW)
  expect(listed.split('\n').slice(0, -1).map(line => line.split(' ')[0])).toEqual(['starting', 'running', 'completed', 'failed', 'interrupted'])
  expect(listed.endsWith(`3 ${HIDDEN_NOTICE}`)).toBe(true)
})

test('codex_list uses the turn end time and includes the exact 30-minute boundary', () => {
  const agents = [
    listAgent('recent', { startedAt: 1, turnEndedAt: LIST_CUTOFF + 1 }),
    listAgent('boundary', { turnEndedAt: LIST_CUTOFF }),
    listAgent('older', { startedAt: LIST_NOW, updatedAt: LIST_NOW, turnEndedAt: LIST_CUTOFF - 1 }),
  ]
  const listed = listText(agents, 'session-1', LIST_NOW)
  expect(listed.split('\n').map(line => line.split(' ')[0])).toEqual(['recent', 'boundary', '1'])
  expect(listText([agents[1]!], 'session-1', LIST_NOW + 1)).toContain('No active or recently finished Codex jobs')
})

test('finished job lines distinguish runtime from time since finishing, without changing the filter', () => {
  const now = 1_800_000_000_000
  const ended = now - 53 * 60_000
  const agent = listAgent('finished', {
    turnStartedAt: ended - 442_000, turnEndedAt: ended,
  })
  expect(describeAgent(agent, now)).toContain('] idle, ran 7m 22s, finished 53m ago, 123 tok: completed')
  expect(resultText(agent, false, now)).toContain('ran 7m 22s, finished 53m ago')
  expect(listText([agent], 'session-1', now, true)).toContain('ran 7m 22s, finished 53m ago')
  expect(listText([agent], 'session-1', now)).toContain('No active or recently finished Codex jobs')
  expect(listText([agent], 'session-1', ended + 5 * 60_000)).toContain('ran 7m 22s, finished 5m ago')
})

test('running and starting job lines keep their elapsed time and omit a previous finish time', () => {
  for (const status of ['running', 'starting'] as const) {
    const agent = listAgent(status, { status, turnStartedAt: LIST_NOW - 190_000, turnEndedAt: LIST_NOW - 300_000 })
    const line = describeAgent(agent, LIST_NOW)
    expect(line).toContain(`] ${status} 3m 10s, 123 tok:`)
    expect(line).not.toContain('ran ')
    expect(line).not.toContain('finished ')
  }
})

test('failed and interrupted job lines retain their status and label both times', () => {
  for (const status of ['failed', 'interrupted'] as const) {
    const agent = listAgent(status, { status, lastTurnStatus: status, turnStartedAt: LIST_NOW - 15_000, turnEndedAt: LIST_NOW - 5_000 })
    expect(describeAgent(agent, LIST_NOW)).toContain(`] ${status}, ran 10s, finished 5s ago, 123 tok: ${status}`)
  }
})

test('finished job lines omit timing when an older record has no turn end timestamp', () => {
  const agent = listAgent('missing-end', { turnEndedAt: 0 })
  expect(describeAgent(agent, LIST_NOW)).toContain('] idle, 123 tok: completed')
  expect(resultText(agent, false, LIST_NOW)).not.toContain('finished ')
  expect(describeAgent(agent, LIST_NOW)).not.toContain('ran ')
})

test('codex_list all=true includes older finished jobs but only this session', () => {
  const agents = [listAgent('old', { turnEndedAt: 1 }), listAgent('elsewhere', { sessionId: 'session-0' })]
  const listed = listText(agents, 'session-1', LIST_NOW, true)
  expect(listed).toMatch(/^old Saved old /)
  expect(listed.split('\n')).toHaveLength(1)
  expect(listed).not.toContain('hidden')
  expect(listed).not.toContain('elsewhere')
})

test('codex_list ends with the hidden count only when jobs are hidden', () => {
  const agents = [listAgent('recent'), listAgent('old', { turnEndedAt: 1 })]
  expect(listText(agents, 'session-1', LIST_NOW).split('\n').at(-1)).toBe(`1 ${HIDDEN_NOTICE}`)
  expect(listText([agents[0]!], 'session-1', LIST_NOW)).not.toContain('hidden')
  expect(listText(agents, 'session-1', LIST_NOW, true)).not.toContain('hidden')
})

test('codex_list distinguishes an empty default list from a session with no jobs', () => {
  const listed = listText([listAgent('old', { turnEndedAt: 1 })], 'session-1', LIST_NOW)
  expect(listed).toBe(`No active or recently finished Codex jobs in this session; 1 ${HIDDEN_NOTICE}`)
  expect(listed.split('\n')).toHaveLength(1)
  expect(listText([], 'session-1', LIST_NOW)).toContain('No Codex agents in this session')
  expect(listText([listAgent('elsewhere', { sessionId: 'session-0' })], 'session-1', LIST_NOW, true)).toContain('No Codex agents in this session')
})

test('codex_list advertises its default window and optional boolean all argument', () => {
  const spec = TOOL_SPECS.find(tool => tool.name === 'codex_list')!
  expect(spec.description).toContain('30 minutes')
  expect(spec.description).toContain('all=true')
  expect(spec.inputSchema).toMatchObject({ type: 'object', properties: { all: { type: 'boolean' } } })
})

test('codex_list all=true shows the full session history, newest first; hidden jobs remain reachable', { timeoutMs: 20_000 }, async ($, on) => {
  const agents: Record<string, CodexAgent> = {
    other: listAgent('other', { startedAt: 99, sessionId: 'session-0', turnEndedAt: 2 }),
  }
  for (let i = 1; i <= 12; i += 1) agents[`j${i}`] = listAgent(`j${i}`, { name: `job ${i}`, startedAt: i, turnEndedAt: 2 })
  const fake = fakeBridge(on, { agents }, {}, {}, LIST_NOW)
  fake.agentList.push({ id: 'j1', type: 'codex:sol', name: 'job 1' })
  await start($, fake, { reattached: true })
  const defaultList = String((await $.tool.call({ tool: 'mcp__codex__codex_list' } as never)).result)
  expect(defaultList).toBe(`No active or recently finished Codex jobs in this session; 12 ${HIDDEN_NOTICE}`)
  expect(String((await $.tool.call({ tool: 'mcp__codex__codex_list', all: false } as never)).result)).toBe(defaultList)
  const listed = String((await $.tool.call({ tool: 'mcp__codex__codex_list', all: true } as never)).result).split('\n')
  expect(listed).toHaveLength(12)
  expect(listed[0]).toMatch(/^j12 job 12 \[gpt-6.1-sol\/high, full-access, approvals ask\] idle, ran 0s, finished 1h 0m ago, 123 tok: completed$/)
  expect(listed[9]).toMatch(/^j3 job 3 /)
  expect(listed[11]).toMatch(/^j1 job 1 /)
  expect(String((await $.tool.call({ tool: 'mcp__codex__codex_result', id: 'j1' } as never)).result)).toContain('Final message:\nOLD RESULT')
  expect(String((await $.tool.call({ tool: 'mcp__codex__codex_result', id: 'other' } as never)).result)).toContain('Final message:\nOLD RESULT')
  expect(await send($, 'job 1', 'continue the hidden job')).toEqual({ isDelivered: true })
  expect(fake.rpcs.map(rpc => rpc.method)).toEqual(['thread/resume', 'turn/start'])
  expect(String((await $.tool.call({ tool: 'mcp__codex__codex_list' } as never)).result)).toContain('j1 job 1 [gpt-6.1-sol/high, full-access, approvals ask] running')
  done(fake)
})

test('running agents show beside the prompt hint, and nothing once none runs', { timeoutMs: 20_000 }, async ($, on) => {
  const fake = fakeBridge(on)
  on('ui.render', { component: 'PromptHint' }, (_$, e) => ({ type: 'Text', children: [`${e.props.hint}|${e.props.tail ?? ''}`] }))
  await start($, fake)
  const hint = { component: 'PromptHint' as const, requestId: 'hint', props: { isDraft: false, isWorking: false, hint: '? for shortcuts' } }
  const ui = await $.ui.mount({ plugin: 'codex', surface: 'terminal', ...hint })
  expect(linesOf((await ui.drawn()) as Node)).toBe('? for shortcuts|')
  await spawn($, fake, 'sleep 20', { name: 'sleeper' })
  await ui.redraw()
  expect(linesOf((await ui.drawn()) as Node)).toBe('? for shortcuts|codex: sleeper (luna)')
  push(fake, note('turn/completed', { threadId: 'th-1', turn: { id: 'turn-1', status: 'completed', items: [] } }))
  await until(fake, async () => (await agentsOf(fake)).a1?.status === 'idle', 'idle')
  await ui.redraw()
  expect(linesOf((await ui.drawn()) as Node)).toBe('? for shortcuts|')
  await ui.unmount()
  done(fake)
})

test('NODE_OPTIONS: preloads of missing absolute files are found and left out, everything else is kept', () => {
  const options = '--require=/gone/restore.cjs --max-old-space-size=4096 -r /kept.cjs --import "file:///gone/a b.mjs" -r ts-node/register'
  expect(nodeOptionPreloads(options)).toEqual(['/gone/restore.cjs', '/kept.cjs', '/gone/a b.mjs'])
  expect(withoutPreloads(options, new Set(['/gone/restore.cjs', '/gone/a b.mjs']))).toBe('--max-old-space-size=4096 -r /kept.cjs -r ts-node/register')
  expect(withoutPreloads('--require "/x y/a.cjs" --inspect', new Set())).toBe('--require "/x y/a.cjs" --inspect')
})

test("the bridge runs without NODE_OPTIONS preloads whose file is gone, which would stop node before it starts", async ($, on) => {
  const fake = fakeBridge(on, {}, { '/kept.cjs': '' })
  fake.env.NODE_OPTIONS = '--require=/var/folders/T/cmux-claude-node-options/restore-node-options.cjs --max-old-space-size=4096 -r /kept.cjs'
  await start($, fake)
  expect(fake.spawnEnvs).toEqual([{ NODE_OPTIONS: '--max-old-space-size=4096 -r /kept.cjs' }])
  done(fake)
})

test('NODE_OPTIONS whose preloads are all on disk leaves the bridge the host environment', async ($, on) => {
  const fake = fakeBridge(on, {}, { '/kept.cjs': '' })
  fake.env.NODE_OPTIONS = '-r /kept.cjs'
  await start($, fake)
  expect(fake.spawnEnvs).toEqual([undefined])
  done(fake)
})

test('a bridge that stops before it is ready refuses the spawn with why and what to do; the next call starts it again', { timeoutMs: 20_000 }, async ($, on) => {
  const fake = fakeBridge(on)
  // As a stale NODE_OPTIONS preload ends node: stderr, then exit code 1, no ready line.
  fake.queue.push({ stderr: "Error: Cannot find module '/tmp/restore.cjs'\nRequire stack:\n- internal/preload\n" })
  fake.exitCode = 1
  fake.closed = true
  const refused = await $.agent.spawn(spawnInput('sleep 20'))
  expect(refused.deny).toContain('the codex bridge stopped before it was ready (exit code 1)')
  expect(refused.deny).toContain("Cannot find module '/tmp/restore.cjs'")
  expect(refused.deny).toContain('The next codex call or Agent spawn starts the bridge again')
  expect(fake.spawnEnvs.length).toBe(1)

  // The cause is gone: the next spawn starts a new relay, with no restart of Claude Code.
  fake.closed = false
  fake.exitCode = 0
  push(fake, { type: 'ready', socket: '/tmp/cxb-test/s', reattached: false, active: {} })
  const spawned = await $.agent.spawn(spawnInput('sleep 20'))
  expect(spawned.deny).toBeUndefined()
  await fake.clock.settle()
  expect(fake.spawnEnvs.length).toBe(2)
  expect(fake.rpcs.map(rpc => rpc.method)).toContain('turn/start')
  done(fake)
})

test("a relay's fatal line refuses the spawn with its message and the daemon log's tail", { timeoutMs: 20_000 }, async ($, on) => {
  const fake = fakeBridge(on)
  push(fake, { type: 'fatal', message: 'cannot run the Codex CLI /nope/codex (spawnSync /nope/codex ENOENT). Install or update it', logTail: '' })
  fake.closed = true
  const refused = await $.agent.spawn(spawnInput('sleep 20'))
  expect(refused.deny).toContain('codex bridge failed: cannot run the Codex CLI /nope/codex')
})

test('a busy store lock neither fails recovery nor a spawn; the next write catches the snapshot up', { timeoutMs: 20_000 }, async ($, on) => {
  const fake = fakeBridge(on)
  fake.storeError = 'Lock file is already being held'
  await start($, fake)
  const spawned = await $.agent.spawn(spawnInput('sleep 20'))
  expect(spawned.deny).toBeUndefined()
  // The record and the first turn are written once the spawn hook returned.
  await until(fake, async () => fake.disk.a1?.status === 'running', 'the job record')
  expect(fake.store.agents).toBeUndefined()

  fake.storeError = null
  push(fake, note('turn/completed', { threadId: 'th-1', turn: { id: 'turn-1', status: 'completed', items: [] } }))
  await until(fake, async () => (await agentsOf(fake)).a1?.status === 'idle', 'the snapshot')
  done(fake)
})

test('digest, activity and token updates leave the store snapshot alone; a status change rewrites it', { timeoutMs: 20_000 }, async ($, on) => {
  const fake = fakeBridge(on)
  await start($, fake)
  await spawn($, fake)
  const writes = () => (fake.store.agents as Record<string, CodexAgent> | undefined)?.a1?.updatedAt
  const before = writes()
  push(fake, note('item/started', { threadId: 'th-1', item: { type: 'commandExecution', command: "/bin/zsh -lc 'sleep 20'" } }))
  push(fake, note('item/completed', { threadId: 'th-1', item: { type: 'commandExecution', command: "/bin/zsh -lc 'sleep 20'", exitCode: 0, status: 'completed' } }))
  push(fake, note('thread/tokenUsage/updated', { threadId: 'th-1', tokenUsage: { total: { totalTokens: 1234 } } }))
  await until(fake, async () => fake.disk.a1?.tokens === 1234, 'tokens on disk')
  expect(fake.disk.a1?.digest).toEqual(['$ sleep 20 -> exit 0'])
  expect(writes()).toBe(before)
  expect((await agentsOf(fake)).a1).toMatchObject({ status: 'running', digest: [], activity: '', tokens: 0 })

  push(fake, note('turn/completed', { threadId: 'th-1', turn: { id: 'turn-1', status: 'completed', items: [] } }))
  await until(fake, async () => (await agentsOf(fake)).a1?.status === 'idle', 'the snapshot')
  expect(writes()).toBeGreaterThan(before as number)
  done(fake)
})

test('a failed recovery is retried on the running relay by the next call, not kept until a reload', { timeoutMs: 20_000 }, async ($, on) => {
  const fake = fakeBridge(on)
  fake.fetchErrors['/registry/read'] = 'registry unreadable'
  await start($, fake)
  const refused = await $.agent.spawn(spawnInput('sleep 20'))
  expect(refused.deny).toContain('codex recovery failed')

  delete fake.fetchErrors['/registry/read']
  const spawned = await $.agent.spawn(spawnInput('sleep 20'))
  expect(spawned.deny).toBeUndefined()
  // The relay that failed recovery serves the retry: no second relay starts.
  expect(fake.spawnEnvs.length).toBe(1)
  done(fake)
})

test('the Codex CLI version: older than the minimum is refused with the found and needed versions and the fix; newer or unknown passes', () => {
  expect(codexVersionError('codex-cli 0.150.3')).toBe(`the Codex CLI is 0.150.3, older than ${MIN_CODEX_VERSION}, the oldest this plugin runs on. ${UPDATE_HINT}`)
  expect(codexVersionError('codex-cli 0.162.0-alpha.2')).toBeUndefined()
  expect(codexVersionError(`codex-cli ${MIN_CODEX_VERSION}-alpha.1`)).toBeUndefined()
  expect(codexVersionError('codex-cli 1.0.0')).toBeUndefined()
  expect(codexVersionError(undefined)).toBeUndefined()
  expect(codexVersionError('codex (dev build)')).toBeUndefined()
})

test('an outdated Codex CLI refuses each codex:* spawn before any thread starts; codex_list still reads jobs and warns', { timeoutMs: 20_000 }, async ($, on) => {
  const fake = fakeBridge(on)
  await start($, fake, { codexVersion: 'codex-cli 0.150.3' })
  const refused = await $.agent.spawn(spawnInput('sleep 20'))
  expect(refused.deny).toBe(`codex: the Codex CLI is 0.150.3, older than ${MIN_CODEX_VERSION}, the oldest this plugin runs on. ${UPDATE_HINT}`)
  expect(fake.spawned).toEqual([])
  expect(fake.rpcs).toEqual([])
  const listed = String((await $.tool.call({ tool: 'mcp__codex__codex_list' } as never)).result)
  expect(listed).toContain('Warning: the Codex CLI is 0.150.3')
  done(fake)
})

test('a current Codex CLI version lets the spawn run', { timeoutMs: 20_000 }, async ($, on) => {
  const fake = fakeBridge(on)
  await start($, fake, { codexVersion: 'codex-cli 0.162.0-alpha.2' })
  await spawn($, fake)
  expect(fake.rpcs.map(rpc => rpc.method)).toContain('turn/start')
  done(fake)
})

/** Ends the running relay, as its process dying does, and lets the plugin see it. */
async function stopRelay(fake: Fake) {
  done(fake)
  await fake.clock.settle()
  await fake.clock.settle()
  fake.closed = false
}

test('a wrapper step that fails, or finds the bridge restarting, waits on codex_await again and never falls to its Claude model', { timeoutMs: 20_000 }, async ($, on) => {
  const fake = fakeBridge(on)
  await start($, fake)
  await spawn($, fake)
  // The step's registry read fails (#7): the hook's failure is answered with codex_await, not the wrapper's model.
  fake.fetchErrors['/registry/read'] = 'registry unreadable'
  const failed = await step($, 'a1')
  expect(failed.chunks[0]).toMatchObject({ kind: 'tool', name: 'mcp__codex__codex_await' })
  delete fake.fetchErrors['/registry/read']

  // The relay stopped: the step does not start or wait for a new one inside its budget; codex_await does that.
  await stopRelay(fake)
  const starts = fake.spawnEnvs.length
  const restarting = await step($, 'a1', 1)
  expect(restarting.chunks[0]).toMatchObject({ kind: 'tool', name: 'mcp__codex__codex_await' })
  expect(fake.spawnEnvs.length).toBe(starts)
  expect(fake.modelSteps).toBe(0)
  push(fake, { type: 'ready', socket: '/tmp/cxb-test/s', reattached: true, active: { 'th-1': 'turn-1' } })
  fake.waitQueue = [completed('turn-1', 'DONE')]
  expect((await awaitCall($, 'a1')).result).toBe('DONE')
  expect(await finalOf($, 'a1', 2)).toBe('DONE')
  expect(fake.modelSteps).toBe(0)
  done(fake)
})

test("a failed hook's refusal names its failure kind and message; a SendMessage whose recipient cannot be read is refused with why", { timeoutMs: 20_000 }, async ($, on) => {
  const fake = fakeBridge(on)
  await start($, fake)
  fake.listError = 'agent list unavailable'
  const refused = await $.agent.spawn(spawnInput('sleep 20'))
  expect(refused.deny).toContain('the Codex job did not start (its hook failed: throw')
  expect(refused.deny).toContain('agent list unavailable')
  const sent = await send($, 'someone', 'hello')
  expect(sent).toMatchObject({ isDelivered: false })
  expect(String((sent as { reason?: string }).reason)).toContain('agent list unavailable')
  done(fake)
})

test('after a relay outage codex_list and a spawn wait for a new relay, past one that stops before it is ready', { timeoutMs: 20_000 }, async ($, on) => {
  const fake = fakeBridge(on)
  await start($, fake)
  const agent = await spawn($, fake)
  await stopRelay(fake)
  // The next relay exits at once; the one after it comes up and reattaches to the daemon, the turn still running.
  fake.failStarts = 1
  push(fake, { type: 'ready', socket: '/tmp/cxb-test/s', reattached: true, active: { 'th-1': 'turn-1' } })
  const listed = await $.tool.call({ tool: 'mcp__codex__codex_list' } as never)
  expect(listed.deny).toBeUndefined()
  expect(String(listed.result)).toContain(String(agent.name))
  expect(fake.spawnEnvs.length).toBe(3)
  expect((await agentsOf(fake)).a1).toMatchObject({ status: 'running', currentTurnId: 'turn-1' })

  await stopRelay(fake)
  fake.failStarts = 1
  push(fake, { type: 'ready', socket: '/tmp/cxb-test/s', reattached: true, active: { 'th-1': 'turn-1' } })
  await spawn($, fake)
  expect(fake.spawnEnvs.length).toBe(5)
  done(fake)
})

const startTexts = (fake: Fake) =>
  fake.rpcs.filter(rpc => rpc.method === 'turn/start').map(rpc => (rpc.params.input as { text: string }[])[0]?.text)

test('SendMessage by name to a finished job the engine no longer lists starts one turn; the resumed wrapper waits for it, never the old report', { timeoutMs: 20_000 }, async ($, on) => {
  const fake = fakeBridge(on)
  await start($, fake)
  await spawn($, fake, 'task', { name: 'finished_job' })
  fake.waitQueue = [completed('turn-1', 'OLD REPORT')]
  expect((await awaitCall($, 'a1')).result).toBe('OLD REPORT')
  expect(await finalOf($, 'a1', 1)).toBe('OLD REPORT')
  expect((await agentsOf(fake)).a1).toMatchObject({ handedBackTurnId: 'turn-1' })

  // The engine dropped the ended wrapper from its list (#8): the name still reaches the job.
  fake.agentList = []
  expect(await send($, 'finished_job', 'next task')).toEqual({ isDelivered: true })
  expect(startTexts(fake)).toEqual(['task', 'next task'])
  expect((await agentsOf(fake)).a1).toMatchObject({ status: 'running', currentTurnId: 'turn-2', handedBackTurnId: null })

  // The engine then resumes the wrapper with the message: session.send's turn is not started twice.
  expect(await $.agent.spawn(spawnInput('next task', { name: 'finished_job', resume: { agentId: 'a1' } }))).toMatchObject({ agentId: 'a1' })
  expect(startTexts(fake)).toEqual(['task', 'next task'])
  const waiting = await step($, 'a1', 2)
  expect(waiting.chunks[0]).toMatchObject({ kind: 'tool', name: 'mcp__codex__codex_await' })
  fake.waitQueue = [completed('turn-2', 'NEW REPORT')]
  expect((await awaitCall($, 'a1')).result).toBe('NEW REPORT')
  expect(await finalOf($, 'a1', 3)).toBe('NEW REPORT')
  expect(fake.modelSteps).toBe(0)
  done(fake)
})

test('a resume the send hook did not match starts the turn from its message, interrupted jobs too; a resume that runs none never hands the old report back', { timeoutMs: 20_000 }, async ($, on) => {
  const fake = fakeBridge(on)
  await start($, fake)
  await spawn($, fake, 'task')
  // The daemon restarted mid-turn (#14.1): the job is interrupted and its wrapper ends with why.
  await stopRelay(fake)
  push(fake, { type: 'ready', socket: '/tmp/cxb-test/s', reattached: false, active: {} })
  expect((await awaitCall($, 'a1')).result).toBe(RESTARTED)
  expect(await finalOf($, 'a1', 1)).toBe(RESTARTED)

  // The engine resumes the wrapper with the message, which no session.send hook turned into a turn.
  expect(await $.agent.spawn(spawnInput('carry on', { resume: { agentId: 'a1' } }))).toMatchObject({ agentId: 'a1' })
  expect(startTexts(fake)).toEqual(['task', 'carry on'])
  expect((await agentsOf(fake)).a1).toMatchObject({ status: 'running', currentTurnId: 'turn-2' })
  expect((await step($, 'a1', 2)).chunks[0]).toMatchObject({ kind: 'tool', name: 'mcp__codex__codex_await' })
  fake.waitQueue = [completed('turn-2', 'CARRIED ON')]
  expect((await awaitCall($, 'a1')).result).toBe('CARRIED ON')
  expect(await finalOf($, 'a1', 3)).toBe('CARRIED ON')

  // A resume with no message runs no turn: the wrapper says so instead of handing CARRIED ON back again.
  expect(await $.agent.spawn(spawnInput('', { resume: { agentId: 'a1' } }))).toMatchObject({ agentId: 'a1' })
  expect(startTexts(fake)).toHaveLength(2)
  const none = "No new Codex turn ran for this message. job_"
  expect(String(await finalOf($, 'a1', 4))).toContain(none)
  expect(String((await awaitCall($, 'a1')).result)).toContain(none)

  // A turn start Codex refuses refuses the resume, with why.
  fake.rpcErrors['turn/start'] = 'thread busy'
  expect((await $.agent.spawn(spawnInput('again', { resume: { agentId: 'a1' } }))).deny).toBe('codex: Codex did not take the message: thread busy')
  done(fake)
})

test('a final message over 20,000 characters arrives whole in the hand-back and codex_result; only the store snapshot clips it', { timeoutMs: 20_000 }, async ($, on) => {
  const fake = fakeBridge(on)
  await start($, fake)
  await spawn($, fake)
  const long = `START\n${'0123456789'.repeat(3_000)}\nEND`
  fake.waitQueue = [completed('turn-1', long)]
  expect((await awaitCall($, 'a1')).result).toBe(long)
  expect(await finalOf($, 'a1', 1)).toBe(long)
  expect(String((await $.tool.call({ tool: 'mcp__codex__codex_result', id: 'a1' } as never)).result)).toContain(`Final message:\n${long}`)
  expect(fake.disk.a1?.lastMessage).toBe(long)
  // The store holds up to 40 jobs under its 4 MiB; the registry file, which wins over it, holds the whole text.
  expect(String((await agentsOf(fake)).a1?.lastMessage)).toHaveLength(20_000)
  done(fake)
})

test('peers reach a Codex job whose wrapper ended: list_agents shows it and message_agent goes to it', { timeoutMs: 20_000 }, async ($, on) => {
  const fake = fakeBridge(on)
  await start($, fake)
  await spawn($, fake, 'sleep 20', { name: 'peer_a' })
  await spawn($, fake, 'sleep 20', { name: 'orphan' })
  // The orphan's wrapper ended while its Codex turn runs (#12): the engine lists it no more.
  fake.agentList = fake.agentList.filter(info => info.name !== 'orphan')
  fake.waitQueue = [{ status: 'message', messages: [{ text: 'ping', to: 'orphan' }] }]
  expect((await awaitCall($, 'a1')).result).toBe('Codex sent a message for orphan:\n\nping')
  expect(fake.rosters.at(-1)).toBe('- main (the Claude Code session that started the jobs)\n- peer_a (codex:luna, running)\n- orphan (codex:luna, running): Sleep a while')
  await step($, 'a1', 1)
  expect(fake.agentCalls).toEqual([{ tool: 'SendMessage', input: { to: 'orphan', summary: 'Codex: ping', message: 'ping' }, agentId: 'a1' }])

  // The delivery steers the orphan's running turn, also when the registry refuses the first
  // read, as the previous relay's does during a reload handover.
  fake.fetchErrorsOnce['/registry/read'] = 'connect ECONNREFUSED'
  fake.fetchErrorsOnce['/registry/write'] = 'ECONNRESET: The socket connection was closed unexpectedly'
  expect(await $.session.send({ to: 'orphan', text: 'ping', origin: { kind: 'model' }, agentId: 'a1' } as never)).toEqual({ isDelivered: true })
  expect(fake.rpcs.filter(rpc => rpc.method === 'turn/steer').map(rpc => rpc.params)).toMatchObject([
    { threadId: 'th-2', expectedTurnId: 'turn-2', input: [{ text: 'Message from agent peer_a:\n\nping' }] },
  ])
  done(fake)
})

test("a wrapper a peer job's message resumed sends main its result before the hand-back, which the engine gives that peer (#18)", { timeoutMs: 20_000 }, async ($, on) => {
  const fake = fakeBridge(on)
  await start($, fake)
  await spawn($, fake, 'sleep 20', { name: 'peer_a' })
  await spawn($, fake, 'sleep 20', { name: 'lead' })
  // lead's wrapper handed back an interruption while Codex kept working on the same turn.
  push(fake, note('turn/completed', { threadId: 'th-2', turn: { id: 'turn-2', status: 'interrupted' } }))
  await until(fake, async () => fake.disk.a2?.status === 'interrupted', 'interrupted')
  expect(String(await finalOf($, 'a2', 1))).toContain('Codex turn interrupted')
  push(fake, note('item/started', { threadId: 'th-2', turnId: 'turn-2', item: { type: 'reasoning' } }))
  await until(fake, async () => fake.disk.a2?.status === 'running', 'running again')

  // peer_a's relayed message resumes lead's wrapper: the engine makes peer_a its caller.
  expect(await $.session.send({ to: 'lead', text: 'ping', origin: { kind: 'model' }, agentId: 'a1' } as never)).toEqual({ isDelivered: true })
  expect(await $.agent.spawn(spawnInput('ping', { name: 'lead', resume: { agentId: 'a2' } }))).toMatchObject({ agentId: 'a2' })
  fake.waitQueue = [completed('turn-2', 'DONE')]
  expect((await awaitCall($, 'a2')).result).toBe('DONE')

  // Main gets the result from lead itself, as lead's own SendMessage call, then the hand-back goes to the caller as always.
  expect(await finalOf($, 'a2', 2)).toBe('DONE')
  const copies = fake.agentCalls.filter(call => call.agentId === 'a2')
  expect(copies).toMatchObject([{ tool: 'SendMessage', input: { to: 'main', message: expect.stringContaining("peer_a's message resumed lead") } }])
  expect(String(copies[0]?.input.message)).toMatch(/\n\nDONE$/)

  // A resume from main makes main the caller again: no copy.
  expect(await send($, 'lead', 'more')).toEqual({ isDelivered: true })
  expect(await $.agent.spawn(spawnInput('more', { name: 'lead', resume: { agentId: 'a2' } }))).toMatchObject({ agentId: 'a2' })
  fake.waitQueue = [completed('turn-3', 'MORE')]
  expect((await awaitCall($, 'a2')).result).toBe('MORE')
  expect(await finalOf($, 'a2', 3)).toBe('MORE')
  expect(fake.agentCalls.filter(call => call.agentId === 'a2')).toHaveLength(1)
  done(fake)
})

/** Moves the clock on in steps until `pending` settles, at most `ms`: how a test lets a wrapper's waits run. */
async function advanceUntil(fake: Fake, pending: Promise<unknown>, ms: number): Promise<void> {
  let isSettled = false
  void pending.then(() => (isSettled = true), () => (isSettled = true))
  for (let moved = 0; moved < ms && !isSettled; moved += 1_000) await fake.clock.advance(1_000)
}

test("a refused copy of a peer-resumed wrapper's result is logged for the user, and Codex starts no turn (#21)", { timeoutMs: 20_000 }, async ($, on) => {
  const fake = fakeBridge(on)
  await start($, fake)
  await spawn($, fake, 'sleep 20', { name: 'peer_a' })
  await spawn($, fake, 'sleep 20', { name: 'lead' })
  push(fake, note('turn/completed', { threadId: 'th-2', turn: { id: 'turn-2', status: 'interrupted' } }))
  await until(fake, async () => fake.disk.a2?.status === 'interrupted', 'interrupted')
  await finalOf($, 'a2', 1)
  push(fake, note('item/started', { threadId: 'th-2', turnId: 'turn-2', item: { type: 'reasoning' } }))
  await until(fake, async () => fake.disk.a2?.status === 'running', 'running again')
  expect(await $.session.send({ to: 'lead', text: 'ping', origin: { kind: 'model' }, agentId: 'a1' } as never)).toEqual({ isDelivered: true })
  expect(await $.agent.spawn(spawnInput('ping', { name: 'lead', resume: { agentId: 'a2' } }))).toMatchObject({ agentId: 'a2' })
  fake.waitQueue = [completed('turn-2', 'DONE')]
  await awaitCall($, 'a2')
  fake.agentCallDeny = 'denied'
  const rpcs = fake.rpcs.length
  expect(await finalOf($, 'a2', 2)).toBe('DONE')
  expect(fake.logs).toContain("codex: lead's result to main was not delivered: denied. codex_result lead reads it.")
  expect(fake.rpcs.slice(rpcs).filter(rpc => rpc.method === 'turn/steer' || rpc.method === 'turn/start')).toEqual([])
  done(fake)
})

test("a stop that cuts a peer-resumed wrapper's result copy keeps it for the next step, which sends it and then hands back (#18)", { plugins: [stopper], timeoutMs: 20_000 }, async ($, on) => {
  const fake = fakeBridge(on)
  await start($, fake)
  await spawn($, fake, 'sleep 20', { name: 'peer_a' })
  await spawn($, fake, 'sleep 20', { name: 'lead' })
  push(fake, note('turn/completed', { threadId: 'th-2', turn: { id: 'turn-2', status: 'interrupted' } }))
  await until(fake, async () => fake.disk.a2?.status === 'interrupted', 'interrupted')
  await finalOf($, 'a2', 1)
  push(fake, note('item/started', { threadId: 'th-2', turnId: 'turn-2', item: { type: 'reasoning' } }))
  await until(fake, async () => fake.disk.a2?.status === 'running', 'running again')
  expect(await $.session.send({ to: 'lead', text: 'ping', origin: { kind: 'model' }, agentId: 'a1' } as never)).toEqual({ isDelivered: true })
  expect(await $.agent.spawn(spawnInput('ping', { name: 'lead', resume: { agentId: 'a2' } }))).toMatchObject({ agentId: 'a2' })
  fake.waitQueue = [completed('turn-2', 'DONE')]
  await awaitCall($, 'a2')
  const { held, open } = gate()
  fake.agentCallHold = held
  const cut = gate()
  fake.stop = cut.held
  const copy = step($, 'a2', 2)
  await until(fake, async () => fake.agentCalls.some(call => call.agentId === 'a2'), 'the result copy')
  cut.open()
  expect((await copy).result.answer).toBe('stopped')
  await until(fake, async () => fake.agentCallCuts === 1, 'the cut')
  await fake.clock.settle()
  expect((await agentsOf(fake)).a2?.resumedBy).toBe('peer_a')
  expect(fake.logs.filter(line => line.includes('result to main'))).toEqual([])
  open()
  fake.agentCallHold = null
  // The next step sends the copy again, then hands DONE back, not a "no new turn" report.
  expect(await finalOf($, 'a2', 3)).toBe('DONE')
  expect(fake.agentCalls.filter(call => call.agentId === 'a2')).toHaveLength(2)
  expect((await agentsOf(fake)).a2?.resumedBy).toBeNull()
  done(fake)
})

test("a message that starts a new turn while a peer-resumed wrapper's result copy waits keeps the wrapper on that turn (#18)",{ timeoutMs: 20_000 }, async ($, on) => {
  const fake = fakeBridge(on)
  await start($, fake)
  await spawn($, fake, 'sleep 20', { name: 'peer_a' })
  await spawn($, fake, 'sleep 20', { name: 'lead' })
  push(fake, note('turn/completed', { threadId: 'th-2', turn: { id: 'turn-2', status: 'interrupted' } }))
  await until(fake, async () => fake.disk.a2?.status === 'interrupted', 'interrupted')
  await finalOf($, 'a2', 1)
  push(fake, note('item/started', { threadId: 'th-2', turnId: 'turn-2', item: { type: 'reasoning' } }))
  await until(fake, async () => fake.disk.a2?.status === 'running', 'running again')
  expect(await $.session.send({ to: 'lead', text: 'ping', origin: { kind: 'model' }, agentId: 'a1' } as never)).toEqual({ isDelivered: true })
  expect(await $.agent.spawn(spawnInput('ping', { name: 'lead', resume: { agentId: 'a2' } }))).toMatchObject({ agentId: 'a2' })
  fake.waitQueue = [completed('turn-2', 'DONE')]
  await awaitCall($, 'a2')
  const { held, open } = gate()
  fake.agentCallHold = held
  const copy = step($, 'a2', 2)
  await until(fake, async () => fake.agentCalls.some(call => call.agentId === 'a2'), 'the result copy')
  expect(await send($, 'lead', 'one more thing')).toEqual({ isDelivered: true })
  open()
  expect((await copy).result.toolUses.map(use => use.name)).toEqual(['mcp__codex__codex_await'])
  done(fake)
})

test('two spawns while the bridge starts: a first turn whose start outlasts a hook budget still starts', { timeoutMs: 40_000 }, async ($, on) => {
  const fake = fakeBridge(on)
  await $.session.start({ cwd: '/work', surface: 'terminal', isInteractive: true })
  // No node for budget-free pauses, and the daemon refuses the second job's first turn/start once:
  // its retry waits on $.clock, which a hook pays out of its budget.
  fake.processRunError = 'node is not on PATH'
  fake.turnStartRefusals['th-2'] = 1
  const spawning = [$.agent.spawn(spawnInput('task a', { name: 'job_a' })), $.agent.spawn(spawnInput('task b', { name: 'job_b' }))]
  push(fake, { type: 'ready', socket: '/tmp/cxb-test/s', reattached: false, active: {} })
  expect((await Promise.all(spawning)).map(spawned => spawned.deny)).toEqual([undefined, undefined])
  await fake.clock.advance(1_000)
  const second = Object.values(await agentsOf(fake)).find(agent => agent.threadId === 'th-2')
  expect(second).toBeDefined()
  fake.waitQueue = [completed('turn-2', 'B DONE')]
  const awaiting = awaitCall($, String(second?.id))
  await advanceUntil(fake, awaiting, 120_000)
  expect((await awaiting).result).toBe('B DONE')
  expect(startTexts(fake).sort()).toEqual(['task a', 'task b'])
  done(fake)
})

test('a job left starting by a start the plugin lost (a reload) ends failed with why, not still starting', { timeoutMs: 20_000 }, async ($, on) => {
  const fake = fakeBridge(on, { agents: { a9: savedAgent('a9', { status: 'starting', currentTurnId: null, sessionId: 'session-1' }) } })
  fake.agentList.push({ id: 'a9', type: 'codex:sol', name: 'lost_start' })
  await start($, fake, { reattached: true })
  const awaiting = awaitCall($, 'a9')
  await advanceUntil(fake, awaiting, 120_000)
  expect(String((await awaiting).result)).toContain('Codex failed: the Codex turn never started')
  expect(fake.rpcs.filter(rpc => rpc.method === 'turn/start')).toEqual([])
  done(fake)
})

test('a failed wait while the bridge reloads does not end the job: the wrapper waits on to the real end', { timeoutMs: 20_000 }, async ($, on) => {
  const fake = fakeBridge(on)
  await start($, fake)
  await spawn($, fake)
  fake.waitQueue = [{ error: { message: 'codex recovery failed: connect ECONNREFUSED 127.0.0.1:5001 (registry/write)' } }, completed('turn-1', 'DONE')]
  expect((await awaitCall($, 'a1')).result).toBe('DONE')
  expect(fake.disk.a1).toMatchObject({ status: 'idle', error: null })
  done(fake)
})

test('a recovery retry still running when its relay exits does not poison the next relay', { timeoutMs: 20_000 }, async ($, on) => {
  const fake = fakeBridge(on)
  fake.fetchErrors['/registry/read'] = 'registry unreadable'
  await start($, fake)
  expect((await $.agent.spawn(spawnInput('sleep 20'))).deny).toContain('codex recovery failed')
  // The next call retries the recovery on the same relay; its registry read hangs while the relay exits, then fails.
  // Its wait for the bridge then sleeps on the test clock instead of spinning on instant pauses.
  fake.processRunError = 'node is not on PATH'
  let release!: () => void
  fake.fetchHolds['/registry/read'] = new Promise<void>(resolve => (release = resolve))
  const listing = $.tool.call({ tool: 'mcp__codex__codex_list' } as never)
  await fake.clock.settle()
  await stopRelay(fake)
  await listing
  delete fake.fetchHolds['/registry/read']
  release()
  await fake.clock.settle()

  // A new daemon on a new socket; the old one is gone, and no call goes to it again.
  delete fake.fetchErrors['/registry/read']
  fake.deadSockets.push('/tmp/cxb-test/s')
  push(fake, { type: 'ready', socket: '/tmp/cxb-test/s2', reattached: false, active: {} })
  expect((await $.agent.spawn(spawnInput('sleep 20'))).deny).toBeUndefined()
  expect((await $.tool.call({ tool: 'mcp__codex__codex_list' } as never)).deny).toBeUndefined()
  expect(fake.spawnEnvs.length).toBe(2)
  done(fake)
})

test('a snapshot copy newer than the registry file never blanks the busy fields on disk', { timeoutMs: 20_000 }, async ($, on) => {
  const onDisk = savedAgent('a1', {
    sessionId: 'session-1', status: 'idle', currentTurnId: null, updatedAt: 1_000,
    digest: ['$ make -> exit 0'], activity: 'completed', tokens: 500, warning: 'slow', lastMessage: 'WHOLE RESULT',
  })
  const snapshot = { ...onDisk, updatedAt: 2_000, digest: [], activity: '', tokens: 0, warning: null, lastMessage: 'WHOLE' }
  const fake = fakeBridge(on, { agents: { a1: snapshot } }, {}, { a1: onDisk })
  fake.agentList.push({ id: 'a1', type: 'codex:sol', name: 'helper' })
  await start($, fake)
  await until(fake, async () => fake.disk.a1?.updatedAt === 2_000, 'the recovery write')
  expect(fake.disk.a1).toMatchObject({ digest: ['$ make -> exit 0'], activity: 'completed', tokens: 500, warning: 'slow', lastMessage: 'WHOLE RESULT' })
  done(fake)
})

const interruptsOf = (fake: Fake) => fake.rpcs.filter(rpc => rpc.method === 'turn/interrupt').map(rpc => rpc.params)

test("TaskStop marks the job stopped (#16): a peer's message is refused and its sender told; main's SendMessage resumes it", { timeoutMs: 20_000 }, async ($, on) => {
  const fake = fakeBridge(on)
  await start($, fake)
  await spawn($, fake, 'sleep 20', { name: 'peer_a' })
  await spawn($, fake, 'sleep 20', { name: 'stopped_b' })
  // The record holds turn-2 while the bridge runs turn-5 (one a hook beside this one started): turn-5 is interrupted.
  fake.waitQueue = [{ status: 'timeout', turnId: 'turn-5' }, { status: 'idle', turn: null }]
  await $.turn.complete({ answer: '', durationMs: 5, isAborted: true, turnId: 't-a2', agentId: 'a2', reason: 'aborted' })
  expect(interruptsOf(fake)).toEqual([{ threadId: 'th-2', turnId: 'turn-5' }])
  expect(typeof fake.disk.a2?.stoppedAt).toBe('number')
  push(fake, note('turn/completed', { threadId: 'th-2', turn: { id: 'turn-2', status: 'interrupted', items: [] } }))
  await until(fake, async () => fake.disk.a2?.status === 'interrupted', 'the interrupted end')

  // peer_a's message_agent to it is not sent: Codex peer_a hears why, and no turn starts on stopped_b.
  fake.waitQueue = [{ status: 'message', messages: [{ text: 'ping', to: 'stopped_b' }] }]
  await awaitCall($, 'a1')
  expect((await step($, 'a1', 1)).result.toolUses[0]?.name).toBe('mcp__codex__codex_await')
  expect(fake.rpcs.filter(rpc => rpc.method === 'turn/steer').map(rpc => rpc.params)).toMatchObject([
    { threadId: 'th-1', expectedTurnId: 'turn-1', input: [{ text: 'Message to stopped_b not delivered: stopped_b was stopped by the user' }] },
  ])
  // Another agent's SendMessage is refused too.
  expect(await $.session.send({ to: 'stopped_b', text: 'ping', origin: { kind: 'model' }, agentId: 'a1' } as never)).toEqual({
    isDelivered: false, reason: 'stopped_b was stopped by the user; only the main session can resume it',
  })
  expect(startTexts(fake)).toEqual(['sleep 20', 'sleep 20'])
  expect(fake.delivered).toEqual([])

  // Main's SendMessage starts a turn and clears the stop.
  expect(await send($, 'stopped_b', 'resume')).toEqual({ isDelivered: true })
  expect(startTexts(fake)).toEqual(['sleep 20', 'sleep 20', 'resume'])
  expect(fake.disk.a2).toMatchObject({ status: 'running', currentTurnId: 'turn-3', stoppedAt: null })
  done(fake)
})

test('TaskStop while the first turn is still starting: that turn never starts', { timeoutMs: 20_000 }, async ($, on) => {
  const fake = fakeBridge(on)
  await start($, fake)
  // The first turn's start is held: its record write is refused once and retried after a pause the clock holds.
  fake.processRunError = 'node is not on PATH'
  fake.fetchErrors['/registry/write'] = 'connect ECONNREFUSED 127.0.0.1:5001'
  expect((await $.agent.spawn(spawnInput('never run', { name: 'early' }))).agentId).toBe('a1')
  await fake.clock.settle()
  delete fake.fetchErrors['/registry/write']
  fake.waitAnswer = { status: 'idle', turn: null }
  await $.turn.complete({ answer: '', durationMs: 5, isAborted: true, turnId: 't-a1', agentId: 'a1', reason: 'aborted' })
  await fake.clock.advance(1_000)
  await until(fake, async () => fake.disk.a1?.status === 'interrupted', 'the stopped record')
  for (let i = 0; i < 5; i += 1) await fake.clock.advance(1_000)
  expect(startTexts(fake)).toEqual([])
  expect(fake.disk.a1).toMatchObject({ status: 'interrupted', lastTurnStatus: 'interrupted', currentTurnId: null })
  expect(typeof fake.disk.a1?.stoppedAt).toBe('number')
  done(fake)
})

test('codex_stop interrupts the turn the bridge runs for a job with no wrapper and a stale record; it says when none runs', { timeoutMs: 20_000 }, async ($, on) => {
  const fake = fakeBridge(on)
  await start($, fake)
  await spawn($, fake, 'task', { name: 'orphan' })
  push(fake, finished('DONE'))
  await until(fake, async () => fake.disk.a1?.status === 'idle', 'idle')
  // The wrapper ended, and a turn the record does not show runs on the thread (#16).
  fake.agentList = []
  fake.waitQueue = [{ status: 'timeout', turnId: 'turn-9' }, { status: 'idle', turn: null }]
  expect((await $.tool.call({ tool: 'mcp__codex__codex_stop', id: 'orphan' } as never)).result).toBe('Stopped orphan: its Codex turn was interrupted.')
  expect(interruptsOf(fake)).toEqual([{ threadId: 'th-1', turnId: 'turn-9' }])
  expect(typeof fake.disk.a1?.stoppedAt).toBe('number')

  fake.waitAnswer = { status: 'idle', turn: null }
  expect(String((await $.tool.call({ tool: 'mcp__codex__codex_stop', id: 'a1' } as never)).result)).toMatch(/^orphan was not running\. It is marked stopped/)
  expect(interruptsOf(fake)).toHaveLength(1)
  expect((await $.tool.call({ tool: 'mcp__codex__codex_stop', id: 'ghost' } as never)).deny).toBe('No Codex agent "ghost". codex_list shows them.')
  done(fake)
})

const subAgentNote = (kind: string, child: string) =>
  note('item/completed', { threadId: 'th-1', turnId: 'turn-1', item: { type: 'subAgentActivity', id: `sub-${kind}`, kind, agentThreadId: child, agentPath: '/root/worker' } })

test("codex_stop stops a lead's sub-agents too; their notes and turns Codex starts itself never revive the stopped job (#19)", { timeoutMs: 20_000 }, async ($, on) => {
  const fake = fakeBridge(on)
  await start($, fake)
  await spawn($, fake, 'lead', { name: 'lead' })
  push(fake, note('item/completed', { threadId: 'th-1', turnId: 'turn-1', item: { type: 'subAgentActivity', id: 's1', kind: 'started', agentThreadId: 'th-child', agentPath: '/root/worker' } }))
  // The lead's turn ends at the first interrupt; its sub-agent's at the second.
  fake.subAgents = { 'th-child': 'turn-c' }
  fake.waitQueue = [{ status: 'timeout', turnId: 'turn-1' }, { status: 'idle', turn: null }, { status: 'timeout', turnId: 'turn-c' }, { status: 'idle', turn: null }]
  expect((await $.tool.call({ tool: 'mcp__codex__codex_stop', id: 'lead' } as never)).result).toBe('Stopped lead: its Codex turn was interrupted, and 1 sub-agent(s) it spawned.')
  expect(interruptsOf(fake)).toEqual([{ threadId: 'th-1', turnId: 'turn-1' }, { threadId: 'th-child', turnId: 'turn-c' }])
  push(fake, note('turn/completed', { threadId: 'th-1', turn: { id: 'turn-1', status: 'interrupted', items: [] } }))
  await until(fake, async () => fake.disk.a1?.status === 'interrupted', 'the interrupted end')

  // A sub-agent finishing later reports on the lead's thread under its ended turn: the job stays interrupted.
  push(fake, subAgentNote('completed', 'th-child'))
  await fake.clock.settle()
  expect(fake.disk.a1).toMatchObject({ status: 'interrupted', currentTurnId: null, warning: null })
  expect(interruptsOf(fake)).toHaveLength(2)
  // Work on the stopped job's ended turn is interrupted (once), not followed as running.
  push(fake, note('item/completed', { threadId: 'th-1', turnId: 'turn-1', item: { type: 'commandExecution', command: 'sleep 99', exitCode: 0 } }))
  push(fake, note('item/started', { threadId: 'th-1', turnId: 'turn-1', item: { type: 'reasoning' } }))
  await until(fake, async () => interruptsOf(fake).length === 3, 'the interrupt of the work after the stop')
  expect(interruptsOf(fake)[2]).toEqual({ threadId: 'th-1', turnId: 'turn-1' })
  expect(fake.disk.a1).toMatchObject({ status: 'interrupted', currentTurnId: null, warning: null })
  // A turn Codex starts by itself on the stopped job is interrupted at once.
  push(fake, note('turn/started', { threadId: 'th-1', turn: { id: 'turn-7' } }))
  await until(fake, async () => interruptsOf(fake).length === 4, 'the interrupt of the self-started turn')
  expect(interruptsOf(fake)[3]).toEqual({ threadId: 'th-1', turnId: 'turn-7' })
  push(fake, note('turn/completed', { threadId: 'th-1', turn: { id: 'turn-7', status: 'interrupted', items: [] } }))
  await until(fake, async () => fake.disk.a1?.status === 'interrupted', 'the second interrupted end')

  // Main's SendMessage resumes it: the turn it starts is not interrupted.
  expect(await send($, 'lead', 'resume')).toEqual({ isDelivered: true })
  push(fake, note('turn/started', { threadId: 'th-1', turn: { id: 'turn-2' } }))
  await fake.clock.settle()
  expect(fake.disk.a1).toMatchObject({ status: 'running', currentTurnId: 'turn-2', stoppedAt: null })
  expect(interruptsOf(fake)).toHaveLength(4)
  done(fake)
})

test('codex_stop says when Codex still runs the turn or a sub-agent after its interrupts, never that it stopped (#19)', { timeoutMs: 20_000 }, async ($, on) => {
  const fake = fakeBridge(on)
  await start($, fake)
  await spawn($, fake, 'lead', { name: 'stubborn' })
  // The bridge reports the turn running through every wait.
  fake.waitAnswer = { status: 'timeout', turnId: 'turn-1' }
  expect((await $.tool.call({ tool: 'mcp__codex__codex_stop', id: 'stubborn' } as never)).result).toBe(
    "stubborn is not stopped: Codex still runs its own turn after 3 interrupts. It is marked stopped (other agents' messages do not start it); codex_stop again, or check codex_list.",
  )
  expect(interruptsOf(fake)).toHaveLength(3)

  // Its turn ended, but a sub-agent it spawned runs on.
  fake.subAgents = { 'th-child': 'turn-c' }
  fake.waitQueue = [{ status: 'idle', turn: null }]
  fake.waitAnswer = { status: 'timeout', turnId: 'turn-c' }
  expect(String((await $.tool.call({ tool: 'mcp__codex__codex_stop', id: 'stubborn' } as never)).result)).toBe(
    "stubborn is not stopped: Codex still runs its sub-agent thread(s) th-child after 3 interrupts. It is marked stopped (other agents' messages do not start it); codex_stop again, or check codex_list.",
  )
  expect(interruptsOf(fake).slice(3)).toEqual([0, 1, 2].map(() => ({ threadId: 'th-child', turnId: 'turn-c' })))
  done(fake)
})
