// Pure logic of the codex plugin: no `$` here (the engine follows `$` only
// within one file, so every engine call lives in register.tsx). Codex
// protocol parameters, how events change an agent, and the texts the model
// and the person read.

import type { ToolSpec } from 'claude-code'

import type { CodexAgent, CodexApprovals, CodexSandbox } from '../types'

export type Settings = {
  codexPath: string
  nodePath: string
  /** Undefined (userConfig per-model): each model's built-in effort (MODEL_EFFORTS). */
  defaultEffort: string | undefined
  defaultSandbox: CodexSandbox
  defaultApprovals: CodexApprovals
}

export type BridgeEvent =
  | { type: 'ready'; socket: string; registry?: string; reattached: boolean; active: Record<string, string>; codexVersion?: string | null; oldBuild?: { build: string | null; turns: number } }
  | { type: 'notification'; method: string; params: Record<string, unknown> }
  | { type: 'request'; id: number | string; method: string; params: Record<string, unknown> }
  | { type: 'exit'; code: number | null; signal: string | null; stderrTail: string[] }
  | { type: 'fatal'; message: string; logTail: string }

/** A failure to show the model as the tool's error. */
export class CodexError extends Error {}

/** Where $.http.fetch sends a bridge endpoint: over the daemon's Unix socket, or on Windows to its loopback URL, which carries the daemon's secret (scripts/bridge.mjs). */
export const bridgeTarget = (socket: string, endpoint: string): { url: string; socketPath?: string } =>
  /^https?:/.test(socket) ? { url: `${socket}${endpoint}` } : { url: `http://codex${endpoint}`, socketPath: socket }

export const PREFIX = 'mcp__codex__'
export const SANDBOXES: CodexSandbox[] = ['read-only', 'workspace-write', 'full-access']
export const APPROVALS: CodexApprovals[] = ['auto', 'ask', 'never', 'yolo']
export const MAX_AGENTS = 40

export const MODEL_ALIASES: Record<string, string> = {
  luna: 'gpt-6-luna',
  sol: 'gpt-6.1-sol',
  astra: 'gpt-6-astra',
  terra: 'gpt-5.6-terra',
}

/** Each model's built-in effort, used when neither userConfig nor the project sets one. */
export const MODEL_EFFORTS: Record<string, string> = { luna: 'max', sol: 'high', astra: 'high', terra: 'high' }
/** The defaultEffort userConfig value (its default) that leaves effort to MODEL_EFFORTS. */
export const PER_MODEL_EFFORT = 'per-model'

/** The alias a model id belongs to, by its family suffix (`gpt-5.6-luna` is luna too); else the id. */
export const aliasOf = (model: string): string =>
  Object.keys(MODEL_ALIASES).find(alias => model === MODEL_ALIASES[alias] || model.endsWith(`-${alias}`)) ?? model

export const UPDATE_HINT = 'Update the Codex CLI: npm i -g @openai/codex@latest, or update the ChatGPT app on macOS.'

/** What the person is told when a reload's relay drives the previous build's daemon (scripts/bridge.mjs drain) while `turns` turns run on it. */
export const oldBuildNotice = (turns: number): string =>
  `Codex plugin updated, but its bridge still runs the previous version for the ${turns} Codex turn(s) running now; the update applies once they end. ` +
  'To apply it now, restart Claude Code (those turns are lost; a SendMessage to each job resumes it afterwards).'

/** The oldest Codex CLI this plugin runs on (its app-server API, and MCP servers outside the job's sandbox). */
export const MIN_CODEX_VERSION = '0.160.0'

const versionParts = (version: string): number[] => version.split('-')[0]!.split('.').map(Number)

/** The x.y.z in `codex --version`'s output (`codex-cli 0.162.0-alpha.2`), or null. */
export const parseCodexVersion = (text: string | null | undefined): string | null =>
  text?.match(/\b(\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?)\b/)?.[1] ?? null

/**
 * Undefined when the Codex CLI the bridge found is new enough, or its version is
 * unknown (an older relay, or output with no version); otherwise the refusal. A
 * prerelease of the minimum counts as the minimum.
 */
export const codexVersionError = (reported: string | null | undefined): string | undefined => {
  const found = parseCodexVersion(reported)
  if (found === null) return undefined
  const have = versionParts(found)
  const need = versionParts(MIN_CODEX_VERSION)
  for (let i = 0; i < need.length; i++) {
    const difference = (have[i] ?? 0) - (need[i] ?? 0)
    if (difference > 0) return undefined
    if (difference < 0) return `the Codex CLI is ${found}, older than ${MIN_CODEX_VERSION}, the oldest this plugin runs on. ${UPDATE_HINT}`
  }
  return undefined
}

/** NODE_OPTIONS flags whose value is a file node loads before any script. */
const PRELOAD_FLAGS = ['--require', '-r', '--import', '--loader', '--experimental-loader']

/** NODE_OPTIONS split as node splits it: on spaces, a double-quoted run kept whole. */
const nodeOptionTokens = (value: string): string[] =>
  [...value.matchAll(/"((?:[^"\\]|\\.)*)"|(\S+)/g)].map(match => match[1] !== undefined ? match[1].replace(/\\(.)/g, '$1') : match[2]!)

/** A preload's file on disk: an absolute path or a file: URL; a package name or relative path is node's to resolve. */
const preloadFile = (value: string): string | null => {
  if (value.startsWith('file:')) {
    try {
      return decodeURIComponent(new URL(value).pathname).replace(/^\/([A-Za-z]:)/, '$1')
    } catch {
      return null
    }
  }
  return value.startsWith('/') || /^[A-Za-z]:[\\/]/.test(value) ? value : null
}

type Preload = { tokens: number; file: string | null }

/** Each token of NODE_OPTIONS, with the file it preloads when it is a preload flag (the flag and a separate value both count). */
const parsePreloads = (tokens: string[]): Preload[] => {
  const parsed: Preload[] = []
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]!
    const flag = PRELOAD_FLAGS.find(name => token.startsWith(`${name}=`))
    if (flag) parsed.push({ tokens: 1, file: preloadFile(token.slice(flag.length + 1)) })
    else if (PRELOAD_FLAGS.includes(token) && i + 1 < tokens.length) {
      parsed.push({ tokens: 2, file: preloadFile(tokens[i + 1]!) })
      i += 1
    } else parsed.push({ tokens: 1, file: null })
  }
  return parsed
}

/** The files NODE_OPTIONS preloads by absolute path, which the plugin checks are on disk. */
export const nodeOptionPreloads = (value: string): string[] =>
  parsePreloads(nodeOptionTokens(value)).flatMap(one => (one.file === null ? [] : [one.file]))

/**
 * NODE_OPTIONS without its preloads of the given missing files. A terminal or tool
 * may preload a file of its own through NODE_OPTIONS and delete it later (cmux's
 * restore-node-options.cjs); every node started after that exits before running
 * a line, and the bridge with it.
 */
export const withoutPreloads = (value: string, missing: ReadonlySet<string>): string => {
  const tokens = nodeOptionTokens(value)
  const kept: string[] = []
  let at = 0
  for (const one of parsePreloads(tokens)) {
    if (one.file === null || !missing.has(one.file)) kept.push(...tokens.slice(at, at + one.tokens))
    at += one.tokens
  }
  return kept.map(token => (/[\s"]/.test(token) ? `"${token.replace(/(["\\])/g, '\\$1')}"` : token)).join(' ')
}

/** What to do about a bridge that would not start; every codex call tries again. */
export const BRIDGE_ADVICE =
  'The next codex call or Agent spawn starts the bridge again. If this repeats, check the plugin\'s nodePath and codexPath settings (and NODE_OPTIONS), then /reload-plugins.'

/** Why the bridge stopped before it was ready: how it ended and the last lines it wrote to stderr. */
export const bridgeStopReason = (ended: string, stderrTail: readonly string[]): string => {
  const tail = stderrTail.map(line => line.trim()).filter(Boolean).slice(-6).join(' | ')
  return `the codex bridge stopped before it was ready (${ended})${tail ? `: ${clip(tail, 1200)}` : ''}. ${BRIDGE_ADVICE}`
}

/**
 * The newest numeric version of the alias's family, regardless of list order.
 * With no family listed, use the fallback id, which modelEffortError refuses.
 */
export const modelFor = (models: Map<string, string[]>, alias: string): string => {
  const family = [...models.keys()].filter(id => id.endsWith(`-${alias}`))
  const version = (id: string): number[] => id.match(/^gpt-(\d+(?:\.\d+)*)-/)?.[1]?.split('.').map(Number) ?? []
  family.sort((a, b) => {
    const av = version(a)
    const bv = version(b)
    for (let i = 0; i < Math.max(av.length, bv.length); i++) {
      const difference = (bv[i] ?? 0) - (av[i] ?? 0)
      if (difference) return difference
    }
    return 0
  })
  return family[0] ?? (MODEL_ALIASES[alias] as string)
}

// ------------------------------------------------------------ text helpers

export const clip = (text: string, max: number): string =>
  text.length <= max ? text : `${text.slice(0, max - 3)}...`

export const firstLine = (text: string): string => text.trim().split('\n')[0] ?? ''

export const elapsed = (from: number, to: number): string => {
  const seconds = Math.max(0, Math.round((to - from) / 1000))
  if (seconds < 60) return `${seconds}s`
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return `${minutes}m ${seconds % 60}s`
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m ${seconds % 60}s`
}

export const formatTokens = (tokens: number): string =>
  tokens >= 1000 ? `${(tokens / 1000).toFixed(tokens >= 10_000 ? 0 : 1)}k tok` : `${tokens} tok`

export const isLive = (agent: CodexAgent): boolean => agent.status === 'running' || agent.status === 'starting'

export const timeOf = (agent: CodexAgent, now: number): string =>
  isLive(agent) ? elapsed(agent.turnStartedAt, now) : agent.turnEndedAt ? elapsed(agent.turnStartedAt, agent.turnEndedAt) : ''

/** Splits a stream of text pieces into whole lines. */
export class LineBuffer {
  private pending = ''

  push(text: string): string[] {
    this.pending += text
    const lines = this.pending.split('\n')
    this.pending = lines.pop() ?? ''
    return lines.filter(line => line.trim() !== '')
  }

  rest(): string[] {
    const rest = this.pending.trim()
    this.pending = ''
    return rest === '' ? [] : [rest]
  }
}

// ------------------------------------------------------------ registry

const MAX_DIGEST = 60
/** The final message's length in the $.store snapshot alone, which holds MAX_AGENTS jobs under the store's 4 MiB. */
const MAX_SNAPSHOT_MESSAGE = 20_000

/** The record as written: the final message whole (the hand-back and codex_result carry it all), the digest bounded. */
export const sanitize = (agent: CodexAgent): CodexAgent => ({
  ...agent,
  digest: agent.digest.slice(-MAX_DIGEST),
})

/**
 * Fields a turn updates many times and recovery never reads: the snapshot holds them
 * empty, so the store (one lock every session shares) is not rewritten for them.
 */
const SNAPSHOT_BLANKS = { digest: [], activity: '', tokens: 0, warning: null }

/** The fields the snapshot blanks or clips (trim), as `agent` holds them: a disk copy's beat a snapshot copy's. */
export const snapshotLossy = (agent: CodexAgent): Partial<CodexAgent> =>
  ({ digest: agent.digest, activity: agent.activity, tokens: agent.tokens, warning: agent.warning ?? null, lastMessage: agent.lastMessage })

/**
 * The $.store snapshot: the live agents and the most recently updated, up to
 * MAX_AGENTS, each final message clipped and its busy fields blank. The registry
 * file holds it whole and wins over a snapshot copy of the same write (reconcileAgents).
 */
export const trim = (agents: Record<string, CodexAgent>): Record<string, CodexAgent> => {
  const list = Object.values(agents)
  const keep = list.length <= MAX_AGENTS ? list : list
    .sort((a, b) => Number(isLive(b)) - Number(isLive(a)) || b.updatedAt - a.updatedAt)
    .slice(0, MAX_AGENTS)
  return Object.fromEntries(keep.map(agent => [agent.id, { ...agent, ...SNAPSHOT_BLANKS, lastMessage: clip(agent.lastMessage, MAX_SNAPSHOT_MESSAGE) }]))
}

/**
 * Whether a write changes what recovery reads (status, turn ids, thread, session, hand-back, outbox...).
 * The latest message alone does not count: the snapshot written as the turn ends carries its final one.
 */
export const snapshotChanged = (before: CodexAgent, after: CodexAgent): boolean => {
  const key = (agent: CodexAgent) => JSON.stringify({ ...agent, ...SNAPSHOT_BLANKS, lastMessage: '', updatedAt: 0 })
  return key(before) !== key(after)
}

export const findIn = (agents: Record<string, CodexAgent>, ref: string): CodexAgent | undefined =>
  agents[ref] ?? Object.values(agents).find(agent => agent.name === ref)

/** findIn for an address: by id any job, by name only one of this session (another session's job by that name is not its agent). */
export const sessionJob = (agents: Record<string, CodexAgent>, sessionId: string, ref: string): CodexAgent | undefined =>
  agents[ref] ?? Object.values(agents).find(agent => agent.sessionId === sessionId && agent.name === ref)

export const byThread = (agents: Record<string, CodexAgent>, threadId: string): CodexAgent | undefined =>
  Object.values(agents).find(agent => agent.threadId === threadId)

export const sorted = (agents: Record<string, CodexAgent>): CodexAgent[] =>
  Object.values(agents).sort((a, b) => b.startedAt - a.startedAt)

export const uniqueName = (agents: Record<string, CodexAgent>, wanted: string): string => {
  const taken = new Set(Object.values(agents).map(agent => agent.name))
  if (!taken.has(wanted)) return wanted
  let n = 2
  while (taken.has(`${wanted} (${n})`)) n += 1
  return `${wanted} (${n})`
}

// ------------------------------------------------------------ codex params

export const sandboxMode = (sandbox: CodexSandbox): string =>
  sandbox === 'full-access' ? 'danger-full-access' : sandbox

/** Passed on every turn/start: a resumed thread otherwise falls back to read-only. */
export const sandboxPolicy = (sandbox: CodexSandbox): Record<string, unknown> => {
  if (sandbox === 'read-only') return { type: 'readOnly', networkAccess: false }
  if (sandbox === 'full-access') return { type: 'dangerFullAccess' }
  return { type: 'workspaceWrite', writableRoots: [], networkAccess: false, excludeTmpdirEnvVar: false, excludeSlashTmp: false }
}

/** ask: the person decides; auto: Codex's reviewer (--approve-for-me); never and yolo: no escalation. */
export const approvalParams = (approvals: CodexApprovals) => ({
  approvalPolicy: approvals === 'never' || approvals === 'yolo' ? 'never' : 'on-request',
  approvalsReviewer: approvals === 'auto' ? 'auto_review' : 'user',
})


export const textInput = (text: string) => [{ type: 'text', text, text_elements: [] }]

/** A requested service tier, set on thread/start and thread/resume only: every turn of the thread inherits it. None requested: the Codex config decides. */
export const serviceTierParams = (serviceTier: string | undefined) => (serviceTier ? { serviceTier } : {})

export const threadResumeParams = (agent: CodexAgent, messaging: MessagingParams | undefined) => ({
  threadId: agent.threadId,
  model: agent.model,
  cwd: agent.cwd,
  sandbox: sandboxMode(agent.sandbox),
  ...approvalParams(agent.approvals),
  ...serviceTierParams(agent.serviceTier),
  excludeTurns: true,
  ...messaging,
})

export const turnStartParams = (agent: CodexAgent, text: string) => ({
  threadId: agent.threadId,
  input: textInput(text),
  model: agent.model,
  effort: agent.effort,
  cwd: agent.cwd,
  sandboxPolicy: sandboxPolicy(agent.sandbox),
  ...approvalParams(agent.approvals),
})

/** Undefined when the pair fits; otherwise the error naming the valid choices. */
export const modelEffortError = (models: Map<string, string[]>, model: string, effort: string): string | undefined => {
  const efforts = models.get(model)
  if (!efforts) {
    const hint = Object.values(MODEL_ALIASES).includes(model) ? ` This Codex CLI lists no model of the ${aliasOf(model)} family. ${UPDATE_HINT}` : ''
    return `Unknown Codex model "${model}". Use luna, sol, astra, terra or one of: ${[...models.keys()].join(', ')}.${hint}`
  }
  if (!efforts.includes(effort)) return `Model ${model} does not take effort "${effort}". Its efforts: ${efforts.join(', ')}.`
  return undefined
}

/**
 * Undefined when the model takes the tier: `default` (standard speed, over a Codex config that selects
 * another), which every model takes, or one model/list lists for it. Otherwise the error naming its tiers:
 * Codex itself drops an unknown tier or downgrades one the model lacks, silently.
 */
export const modelTierError = (tiers: Map<string, string[]>, model: string, tier: string): string | undefined => {
  const valid = ['default', ...(tiers.get(model) ?? []).filter(id => id !== 'default')]
  return valid.includes(tier) ? undefined : `Model ${model} does not take service tier "${tier}". Its tiers: ${valid.join(', ')}.`
}

// ------------------------------------------------------------ events

export type Item = {
  type: string
  text?: string
  phase?: string | null
  command?: string
  exitCode?: number | null
  status?: string
  changes?: { path: string; kind: unknown }[]
  server?: string
  tool?: string
  content?: { type: string; text?: string }[]
}

export const finalMessage = (items: readonly Item[]): string | null => {
  const messages = items.filter(item => item.type === 'agentMessage' && typeof item.text === 'string' && item.text !== '')
  const final = messages.filter(item => item.phase === 'final_answer').at(-1) ?? messages.at(-1)
  return final?.text ?? null
}

/** The words of a POSIX-shell-quoted command line ('…' literal, "…" and bare \ escaping); null when a quote is open. */
function shellWords(line: string): string[] | null {
  const words: string[] = []
  let word: string | null = null
  for (let i = 0; i < line.length; i += 1) {
    const c = line[i] as string
    if (c === ' ' || c === '\t' || c === '\n') {
      if (word !== null) words.push(word)
      word = null
      continue
    }
    word ??= ''
    if (c === "'") {
      const end = line.indexOf("'", i + 1)
      if (end < 0) return null
      word += line.slice(i + 1, end)
      i = end
    } else if (c === '"') {
      for (i += 1; i < line.length && line[i] !== '"'; i += 1) {
        if (line[i] === '\\' && '"\\$`\n'.includes(line[i + 1] ?? 'x')) i += 1
        word += line[i]
      }
      if (i >= line.length) return null
    } else if (c === '\\' && i + 1 < line.length) {
      i += 1
      word += line[i]
    } else word += c
  }
  if (word !== null) words.push(word)
  return words
}

const SHELL = /(?:^|[\\/])(?:ba|z)?sh$|(?:pwsh|powershell)(?:\.exe)?$/i

/**
 * The script of a command Codex reports as a shell running it, else the command:
 * Codex quotes the argv POSIX-style, `/bin/zsh -lc '<script>'` on macOS and
 * Linux, `"C:\\...\\pwsh.exe" -Command '<script>'` on Windows (pieces of the
 * script in '…' and "…" by turns).
 */
export const shortCommand = (command: string): string => {
  const words = shellWords(command)
  const flag = words?.findIndex((word, i) => i > 0 && /^-(?:l?c|command)$/i.test(word)) ?? -1
  const script = words && flag > 0 && flag === words.length - 2 && SHELL.test(words[0] as string) ? (words[flag + 1] as string) : command
  return clip(script, 160)
}

const changeKind = (kind: unknown) =>
  typeof kind === 'string' ? kind : typeof kind === 'object' && kind !== null ? String((kind as { type?: string }).type ?? 'edit') : 'edit'

export function itemStarted(item: Item): Partial<CodexAgent> | null {
  if (item.type === 'commandExecution' && item.command) return { activity: `$ ${shortCommand(item.command)}` }
  if (item.type === 'fileChange') return { activity: `editing ${(item.changes ?? []).map(one => one.path).join(', ')}` }
  if (item.type === 'reasoning') return { activity: 'thinking' }
  if (item.type === 'mcpToolCall') return { activity: `tool ${item.server}.${item.tool}` }
  if (item.type === 'webSearch') return { activity: 'searching the web' }
  return null
}

export function itemCompleted(agent: CodexAgent, item: Item): Partial<CodexAgent> {
  if (item.type === 'commandExecution' && item.command) {
    const result = item.status === 'declined' ? 'declined' : `exit ${item.exitCode ?? '?'}`
    return { activity: 'thinking', digest: [...agent.digest, `$ ${shortCommand(item.command)} -> ${result}`] }
  }
  if (item.type === 'fileChange') {
    const files = (item.changes ?? []).map(one => `${changeKind(one.kind)} ${one.path}`).join(', ')
    return { activity: 'thinking', digest: [...agent.digest, `files (${item.status ?? 'done'}): ${files}`] }
  }
  if (item.type === 'agentMessage' && typeof item.text === 'string' && item.text !== '') {
    return {
      lastMessage: item.text,
      activity: clip(firstLine(item.text), 160),
      digest: [...agent.digest, `${item.phase === 'final_answer' ? 'answer' : 'note'}: ${clip(firstLine(item.text), 200)}`],
    }
  }
  if (item.type === 'userMessage' && agent.digest.length > 0) {
    const text = (item.content ?? []).map(part => part.text ?? '').join(' ')
    return { digest: [...agent.digest, `steer: ${clip(firstLine(text), 200)}`] }
  }
  return {}
}

/** The agent after its turn ended, from turn/completed's `turn`. */
export function afterTurn(agent: CodexAgent, turn: Record<string, unknown>, now: number): Partial<CodexAgent> {
  const status = String(turn.status ?? 'completed')
  const error = (turn.error as { message?: string } | null)?.message ?? null
  const final = finalMessage((turn.items as Item[] | undefined) ?? [])
  return {
    status: status === 'completed' ? 'idle' : status === 'interrupted' ? 'interrupted' : 'failed',
    currentTurnId: null,
    lastTurnId: String(turn.id ?? agent.currentTurnId ?? ''),
    lastTurnStatus: status,
    error: error ?? (status === 'failed' ? 'the turn failed' : null),
    activity: status,
    turnEndedAt: now,
    ...(final !== null ? { lastMessage: final } : {}),
  }
}

/** The wait before each retry with "continue" of a turn that failed at capacity; when the last retry fails too, the job fails. */
export const CAPACITY_RETRY_MS = [30_000, 60_000, 120_000, 240_000]

const CAPACITY_TEXT = /at capacity|overloaded|\b(?:503|529)\b/i

/**
 * Whether the turn failed because the model was at capacity: codexErrorInfo
 * serverOverloaded or an HTTP 503/529 nested in it, capacity in its message, or in
 * the warning Codex's `error` notification left (the turn's own error may be generic).
 */
export function isCapacityFailure(agent: CodexAgent, turn: Record<string, unknown>): boolean {
  if (turn.status !== 'failed') return false
  const error = turn.error as { message?: string; codexErrorInfo?: unknown } | null | undefined
  return /serverOverloaded|"httpStatusCode":(?:503|529)\b/.test(JSON.stringify(error?.codexErrorInfo ?? null))
    || CAPACITY_TEXT.test(error?.message ?? '')
    || CAPACITY_TEXT.test(agent.warning ?? '')
}

/**
 * The agent after its turn ended. A turn that failed because the model was at
 * capacity leaves the job live, waiting CAPACITY_RETRY_MS[retries so far] for a
 * retry with "continue" on the same thread; past the last one the job fails.
 */
export function afterTurnEnd(agent: CodexAgent, turn: Record<string, unknown>, now: number): Partial<CodexAgent> {
  if (!isCapacityFailure(agent, turn)) return { ...afterTurn(agent, turn, now), capacityRetries: 0 }
  // Both the turn/completed notification and a codex_await poll report the end.
  if (agent.capacityRetryAt && agent.lastTurnId === String(turn.id)) return {}
  const retries = agent.capacityRetries ?? 0
  const wait = CAPACITY_RETRY_MS[retries]
  const reason = (turn.error as { message?: string } | null | undefined)?.message ?? 'the model is at capacity'
  if (wait === undefined) return { ...afterTurn(agent, turn, now), error: `${reason} (still at capacity after ${retries} retries with "continue")` }
  return {
    status: 'starting',
    currentTurnId: null,
    lastTurnId: String(turn.id),
    lastTurnStatus: 'failed',
    activity: 'waiting to retry',
    error: reason,
    warning: `capacity: retrying with "continue" in ${wait / 1000} s`,
    capacityRetryAt: now + wait,
    digest: [...agent.digest, `capacity: retry ${retries + 1} of ${CAPACITY_RETRY_MS.length} with continue in ${wait / 1000} s`],
  }
}

// ------------------------------------------------------------ approvals

export const ALLOW_ONCE = 'Allow once'
export const ALLOW_SESSION = 'Allow for session'
export const ALLOW_ALWAYS = 'Allow always'
export const DENY = 'Deny'

export type Verdict = { kind: 'once' | 'session' | 'always' | 'deny' } | { kind: 'other'; text: string }

export const verdictOf = (answer: string): Verdict =>
  answer === ALLOW_ONCE
    ? { kind: 'once' }
    : answer === ALLOW_SESSION
      ? { kind: 'session' }
      : answer === ALLOW_ALWAYS
        ? { kind: 'always' }
        : answer === DENY
          ? { kind: 'deny' }
          : { kind: 'other', text: answer }

/**
 * The command prefix Codex proposes to allow from now on, when it proposes one.
 * "Allow always" answers with it, and Codex itself appends a `prefix_rule` to
 * ~/.codex/rules/default.rules, so later matching commands run unasked.
 */
export const proposedRule = (method: string, params: Record<string, unknown>): string[] | null => {
  const proposed = params.proposedExecpolicyAmendment
  if (method !== 'item/commandExecution/requestApproval' || !Array.isArray(proposed) || proposed.length === 0) return null
  return proposed.map(String)
}

/** The dialog's options: "Allow always" only where Codex can persist a rule. */
export const approvalOptions = (method: string, params: Record<string, unknown>): string[] =>
  proposedRule(method, params) ? [ALLOW_ONCE, ALLOW_SESSION, ALLOW_ALWAYS, DENY] : [ALLOW_ONCE, ALLOW_SESSION, DENY]

export const grantedProfile = (requested: Record<string, unknown>): Record<string, unknown> =>
  Object.fromEntries(Object.entries(requested).filter(([, value]) => value !== null))

/** The question for a server request this plugin asks about, or null for one it declines unasked. */
export function approvalQuestion(method: string, params: Record<string, unknown>, who: string): string | null {
  if (method === 'item/commandExecution/requestApproval') {
    const command = typeof params.command === 'string' ? shortCommand(params.command) : '(command not shown)'
    return `${who} wants to run: ${command}`
  }
  if (method === 'item/fileChange/requestApproval') {
    const root = typeof params.grantRoot === 'string' ? ` (write access under ${params.grantRoot})` : ''
    return `${who} wants to change files${root}`
  }
  if (method === 'item/permissions/requestApproval') {
    const requested = (params.permissions as Record<string, unknown> | undefined) ?? {}
    return `${who} asks for extra permissions: ${clip(JSON.stringify(grantedProfile(requested)), 300)}`
  }
  return null
}

/** The JSON-RPC answer to a server request, given the person's verdict (null when not asked). */
export function approvalAnswer(
  method: string,
  params: Record<string, unknown>,
  verdict: Verdict | null,
): { result: unknown } | { error: { code: number; message: string } } {
  if (verdict && (method === 'item/commandExecution/requestApproval' || method === 'item/fileChange/requestApproval')) {
    const rule = proposedRule(method, params)
    if (verdict.kind === 'always' && rule) {
      return { result: { decision: { acceptWithExecpolicyAmendment: { execpolicy_amendment: rule } } } }
    }
    const decision =
      verdict.kind === 'once' ? 'accept' : verdict.kind === 'session' || verdict.kind === 'always' ? 'acceptForSession' : 'decline'
    return { result: { decision } }
  }
  if (verdict && method === 'item/permissions/requestApproval') {
    const isAllowed = verdict.kind === 'once' || verdict.kind === 'session' || verdict.kind === 'always'
    const requested = (params.permissions as Record<string, unknown> | undefined) ?? {}
    return { result: { permissions: isAllowed ? grantedProfile(requested) : {}, scope: verdict.kind === 'once' ? 'turn' : 'session' } }
  }
  if (method === 'mcpServer/elicitation/request') return { result: { action: 'decline', content: null, _meta: null } }
  return { error: { code: -32601, message: `${method} is not supported by the Claude Code codex plugin` } }
}

/** The digest line recording how a server request was answered. */
export function approvalDigest(method: string, params: Record<string, unknown>, verdict: Verdict | null): string {
  const what =
    method === 'item/commandExecution/requestApproval'
      ? `$ ${typeof params.command === 'string' ? shortCommand(params.command) : '?'}`
      : method === 'item/fileChange/requestApproval'
        ? 'file change'
        : method === 'item/permissions/requestApproval'
          ? 'extra permissions'
          : method
  return `approval: ${what} -> ${verdictOutcome(verdict, proposedRule(method, params))}`
}

function verdictOutcome(verdict: Verdict | null, rule: string[] | null): string {
  if (verdict === null) return 'declined (not supported here)'
  switch (verdict.kind) {
    case 'once':
      return 'approved by user (once)'
    case 'session':
      return 'approved by user (session)'
    case 'always':
      return rule ? `approved by user (always: rule ${rule.join(' ')})` : 'approved by user (session; no rule offered)'
    case 'deny':
      return 'declined by user'
    case 'other':
      return `declined by user: ${clip(firstLine(verdict.text), 120)}`
  }
}

/** The digest line for Codex's own reviewer (approvals: auto). */
export function autoReviewDigest(params: Record<string, unknown>): string {
  const review = (params.review ?? {}) as { status?: string; riskLevel?: string | null; rationale?: string | null }
  const action = (params.action ?? {}) as { type?: string; command?: string; files?: string[]; host?: string; toolName?: string }
  const what =
    action.type === 'command' && action.command
      ? `$ ${shortCommand(action.command)}`
      : action.type === 'applyPatch'
        ? `files ${(action.files ?? []).join(', ')}`
        : action.type === 'networkAccess'
          ? `network ${action.host}`
          : (action.type ?? 'action')
  const risk = review.riskLevel ? `, ${review.riskLevel} risk` : ''
  const why = review.rationale ? `: ${clip(firstLine(review.rationale), 160)}` : ''
  return `approval: ${what} -> auto-reviewer ${review.status ?? '?'}${risk}${why}`
}

// ------------------------------------------------------------ project config

/** `effort` undefined: the model's own built-in (effortFor). `tier` only from the project: no userConfig sets it. */
export type Defaults = { effort: string | undefined; sandbox: CodexSandbox; approvals: CodexApprovals; tier?: string }

export const PROJECT_CONFIG = '.claude/codex.json'

/** Parses a project's .claude/codex.json: optional defaults {effort, sandbox, approvals, tier}. */
export function parseProjectConfig(text: string, path: string): Partial<Defaults> {
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch (error) {
    throw new CodexError(`${path} is not valid JSON: ${String(error)}`)
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new CodexError(`${path} must hold a JSON object`)
  const config = parsed as Record<string, unknown>
  const out: Partial<Defaults> = {}
  for (const key of ['effort', 'sandbox', 'approvals', 'tier'] as const) {
    const value = config[key]
    if (value === undefined) continue
    if (typeof value !== 'string' || value === '') throw new CodexError(`${path}: "${key}" must be a non-empty string`)
    if (key === 'sandbox' && !SANDBOXES.includes(value as CodexSandbox)) throw new CodexError(`${path}: sandbox must be one of ${SANDBOXES.join(', ')}`)
    if (key === 'approvals' && !APPROVALS.includes(value as CodexApprovals)) throw new CodexError(`${path}: approvals must be one of ${APPROVALS.join(', ')}`)
    if (key === 'sandbox') out.sandbox = value as CodexSandbox
    else if (key === 'approvals') out.approvals = value as CodexApprovals
    else if (key === 'tier') out.tier = value
    else out.effort = value
  }
  return out
}

/** The directories from `cwd` up to `root` (or up to / when cwd is not under root); Windows paths split at \ too and end at the drive, `X:`. */
export function configDirs(cwd: string, root: string): string[] {
  const dirs: string[] = []
  const top = root.replace(/[\\/]+$/, '') || '/'
  let dir = cwd.replace(/[\\/]+$/, '') || '/'
  for (;;) {
    dirs.push(dir)
    const cut = Math.max(dir.lastIndexOf('/'), dir.lastIndexOf('\\'))
    if (dir === top || dir === '/' || cut < 0) return dirs
    dir = dir.slice(0, cut) || '/'
  }
}

/** Precedence: prompt header lines > project config > userConfig > built-ins (sandbox and approvals: the manifest defaults; effort: MODEL_EFFORTS). */
export const effectiveDefaults = (settings: Settings, project: Partial<Defaults>): Defaults => ({
  effort: project.effort ?? settings.defaultEffort,
  sandbox: project.sandbox ?? settings.defaultSandbox,
  approvals: project.approvals ?? settings.defaultApprovals,
  ...(project.tier ? { tier: project.tier } : {}),
})

/** The effort a `codex:<alias>` spawn runs with when its prompt sets none. */
export const effortFor = (defaults: Defaults, alias: string): string => defaults.effort ?? (MODEL_EFFORTS[alias] as string)

/** The sandbox and approvals a spawn runs with; yolo forces full access. */
export function permissionsFor(
  args: { sandbox?: string; approvals?: string },
  defaults: Defaults,
): { sandbox: CodexSandbox; approvals: CodexApprovals } {
  let approvals = (args.approvals ?? defaults.approvals) as CodexApprovals
  if (!APPROVALS.includes(approvals)) throw new CodexError(`approvals must be one of ${APPROVALS.join(', ')}`)
  // A project default of yolo with an explicit narrower sandbox: that sandbox, still no prompts.
  if (approvals === 'yolo' && args.approvals === undefined && args.sandbox !== undefined && args.sandbox !== 'full-access') {
    approvals = 'never'
  }
  if (approvals === 'yolo') {
    if (args.sandbox !== undefined && args.sandbox !== 'full-access') {
      throw new CodexError(`approvals yolo runs with sandbox full-access; sandbox "${args.sandbox}" contradicts it`)
    }
    return { sandbox: 'full-access', approvals }
  }
  const sandbox = (args.sandbox ?? defaults.sandbox) as CodexSandbox
  if (!SANDBOXES.includes(sandbox)) throw new CodexError(`sandbox must be one of ${SANDBOXES.join(', ')}`)
  return { sandbox, approvals }
}

// ------------------------------------------------------------ codex-msg

/** The MCP server, scripts/codex-msg, through which a job messages the session's agents; Codex starts it outside the job's sandbox. */
export const MSG_SERVER = 'claude_agents'

/** What thread/start and thread/resume take so a job can message the session's agents: the server in `config`, its use in the developer instructions. */
export const messagingParams = (node: string, root: string, socketPath: string, key: string) => ({
  config: { mcp_servers: { [MSG_SERVER]: { command: node, args: [`${root}/scripts/codex-msg`, socketPath, key] } } },
  developerInstructions: [
    'You run as a background job of a Claude Code session, which gets your final message when your turn ends.',
    `To message that session while you work, call the message_agent tool of the ${MSG_SERVER} MCP server with the text.`,
    'To message another agent of the session (another Codex job or a Claude subagent), pass its name as `to`: the name your task gives, or one the list_agents tool of the same server shows.',
    'Use it for a question you need answered, a blocker, an important interim finding, or coordination with a peer; never for progress updates, and never for your final result.',
    'A reply arrives as a new user message in your turn; one from another agent starts with "Message from agent <name>:". Keep working on what you can while you wait for it.',
    `An agent that another Codex agent started (a Codex sub-agent or helper) reports to its lead through Codex's own agent tools and never calls the ${MSG_SERVER} tools.`,
  ].join('\n'),
})

/** How a message from another agent reaches a Codex job, so it knows whom to answer. */
export const fromAgent = (sender: string, text: string): string => `Message from agent ${sender}:\n\n${text}`

/** The list_agents answer: main, then each agent of the session as one line. */
export function rosterText(agents: readonly { name: string; type: string; status: string; description: string }[]): string {
  const lines = agents.map(agent => `- ${agent.name} (${agent.type}, ${agent.status})${agent.description ? `: ${agent.description}` : ''}`)
  return ['- main (the Claude Code session that started the jobs)', ...lines].join('\n')
}

export type MessagingParams = ReturnType<typeof messagingParams>

// ------------------------------------------------------------ native agent types

/**
 * Each model alias is a native agent type, `codex:<alias>`. Its subagent is a
 * wrapper: the plugin starts the Codex turn with the spawn's own prompt, and
 * answers every model request of the wrapper's loop itself (turn.step), so no
 * Claude model reads or rewrites the task or the result.
 */
export const AGENT_PREFIX = 'codex:'
export const AWAIT_TOOL = `${PREFIX}codex_await`
/** The wrapper's Claude model: named because the definition needs one, and never called. */
export const WRAPPER_MODEL = 'haiku'
/** How a background subagent hands its report back where the engine requires it (auto mode); elsewhere its final text is the report. */
export const HANDBACK_TOOL = 'SubagentHandback'

/** The alias a `codex:<alias>` agent type names, or undefined for any other type. */
export const aliasOfType = (subagentType: string): string | undefined => {
  if (!subagentType.startsWith(AGENT_PREFIX)) return undefined
  const alias = subagentType.slice(AGENT_PREFIX.length)
  return Object.hasOwn(MODEL_ALIASES, alias) ? alias : undefined
}

/** When to pick each type: the main model reads this first in the agent listing. */
const WHEN_TO_USE: Record<string, string> = {
  sol: 'Default Codex agent for normal tasks: implementation, debugging, analysis, review, anything needing judgement.',
  luna: 'For simple mechanical work and searches: find/grep/list, bulk renames, boilerplate, straightforward well-specified edits, data gathering. Cheap and fast; not for tasks needing judgement (use codex:sol).',
  astra: 'Use ONLY when the user explicitly asks for astra; otherwise use codex:sol.',
  terra: 'Use ONLY when the user explicitly asks for terra; otherwise use codex:sol.',
}

const effortsOf = (alias: string): string => (alias === 'luna' ? 'low|medium|high|xhigh|max' : 'low|medium|high|xhigh|max|ultra')

/** The listing line the main model reads for `codex:<alias>`; `defaults` are the effective ones at session start. */
export function agentDescription(alias: string, defaults: Defaults): string {
  const family = alias.charAt(0).toUpperCase() + alias.slice(1)
  return [
    `${WHEN_TO_USE[alias]} OpenAI Codex on the newest ${family} model, effort ${effortFor(defaults, alias)}.`,
    'Codex gets your prompt verbatim, sees nothing of this conversation, and its final message is the result. Always runs in the background.',
    'Optional header lines at the top of the prompt, stripped before Codex sees it:',
    `"effort: ${effortsOf(alias)}";`,
    `"sandbox: read-only|workspace-write|full-access" (OS-enforced; workspace-write writes only in the cwd plus the temp directory; default ${defaults.sandbox});`,
    `"approvals: auto|ask|never|yolo" (default ${defaults.approvals}; auto: Codex's own reviewer decides escalations, looser than Claude's auto mode; ask: the user approves each; never: the sandbox alone decides; yolo: no sandbox and no approvals, ONLY when the user explicitly asked for it);`,
    `"tier: default|<id>" (default: standard speed; another id must be a service tier the model lists, such as priority, Codex's fast mode, which uses quota faster; without this line the project's tier applies, else the Codex config's).`,
    `Project defaults: ${PROJECT_CONFIG}.`,
    'Codex may message you mid-task as this agent. SendMessage to it steers the running Codex turn, or starts a new turn on the same thread once it finished; TaskStop interrupts it.',
    'The Agent call accepts an optional `name` no running or recently finished agent has (auto-generated when omitted): other agents (Codex jobs through message_agent, Claude subagents through SendMessage) reach it by that name; list peer names in each prompt.',
  ].join(' ')
}

/** What the wrapper's model would follow if it ever ran (only when the plugin's turn.step hook failed). */
export const WRAPPER_PROMPT = [
  'You relay one OpenAI Codex job that the codex plugin has already started with your task.',
  `Call the ${AWAIT_TOOL} tool with no arguments: it blocks until the Codex turn ends. While it says the job is still running, call it again.`,
  'When it returns a message from Codex, send exactly the message text it returned with SendMessage to the agent it names, then call it again.',
  `When it returns the result, deliver exactly that text, nothing added, removed or reworded: with ${HANDBACK_TOOL} when you have that tool, else as your reply.`,
  'Never do the task yourself and never call any other tool.',
  `If ${AWAIT_TOOL} fails or returns an error, call it again: the Codex job may still run, and only the result it returns ends your work.`,
  'Never compose a message, status or report of your own: relay only text the tool returned, and never diagnose the tool yourself.',
].join(' ')

const HEADER_KEYS = ['effort', 'sandbox', 'approvals', 'tier'] as const
type HeaderKey = (typeof HEADER_KEYS)[number]
export type PromptHeader = Partial<Record<HeaderKey, string>> & { body: string }

const HEADER_LINE = /^[ \t]*(effort|sandbox|approvals|tier)[ \t]*:[ \t]*(\S+)[ \t]*\r?$/i

/** Reads the `effort:`, `sandbox:`, `approvals:` and `tier:` lines at the top of a prompt; `body` is the rest, as given. */
export function parseHeader(prompt: string): PromptHeader {
  const lines = prompt.split('\n')
  const header: PromptHeader = { body: prompt }
  let count = 0
  for (const line of lines) {
    const match = HEADER_LINE.exec(line)
    if (!match) break
    const key = (match[1] as string).toLowerCase() as HeaderKey
    if (header[key] !== undefined) throw new CodexError(`the prompt's header sets ${key} twice`)
    header[key] = (match[2] as string).toLowerCase()
    count += 1
  }
  if (count > 0) header.body = lines.slice(count).join('\n').replace(/^(?:[ \t]*\r?\n)+/, '')
  return header
}

/** The wrapper's final answer once the Codex turn ended: on success the Codex final message, verbatim. */
export function wrapperAnswer(agent: CodexAgent): string {
  if (agent.status === 'failed') return `Codex failed: ${agent.error ?? 'the turn failed'}`
  if (agent.status === 'interrupted') return agent.error ? `Codex turn interrupted: ${agent.error}` : 'Codex turn interrupted.'
  return agent.lastMessage || '(Codex finished without a final message.)'
}

/**
 * Claude Code's limits on a teammate's idle notification, as its builds 2.1.335 to 2.1.337 set them. They are
 * not documented: should a release lower them, the session.receive hook's debug line says Claude Code cut a
 * Codex teammate's report though the wrapper kept it within these.
 * `result`: the teammate's final text, trimmed, is cut to this many characters and "[result truncated — ask
 * the agent for the rest via SendMessage]" appended. `frame`: a notification whose JSON passes this many
 * characters has its longest field halved until it fits, its result losing its end. Results delivered together
 * also share a budget (16,000 characters): the oldest that does not fit loses its whole result to a note.
 */
export const IDLE_NOTIFICATION_LIMITS = { result: 4_000, frame: 6_608 } as const

/**
 * What a teammate wrapper sends whole: under the result cap with room for the trim, and with its JSON (quotes,
 * backslashes and control characters escaped) under the frame with room for the notification's other fields
 * (sender, time, a summary of at most 416 characters, keys: under 1,000 together).
 */
export const TEAMMATE_REPORT_LIMIT = IDLE_NOTIFICATION_LIMITS.result - 100
export const TEAMMATE_REPORT_JSON_LIMIT = IDLE_NOTIFICATION_LIMITS.frame - 1_000

/** The length of a text as JSON escapes it, without its quotes. */
const jsonLength = (text: string): number => JSON.stringify(text).length - 2

/**
 * The first lines of `text` and `note` after them, at most `maxLength` characters and `maxJson` as JSON escapes
 * them: ending on a line break when one is near, never on half a surrogate pair. A note too long to leave room
 * shows no text at all.
 */
function headWithNote(text: string, note: (shown: number) => string, maxLength: number, maxJson: number): string {
  // The note at its longest.
  const noteLength = Math.max(note(text.length).length, jsonLength(note(text.length)))
  let room = Math.max(0, Math.min(maxLength, maxJson) - noteLength)
  let head = text.slice(0, room)
  while (head.length > 0 && jsonLength(head) + noteLength > maxJson) {
    room = Math.floor(room * 0.9)
    head = head.slice(0, room)
  }
  if (head.length < text.length) {
    const lineEnd = head.lastIndexOf('\n')
    if (lineEnd > room / 2) head = head.slice(0, lineEnd)
    if (/[\uD800-\uDBFF]$/.test(head)) head = head.slice(0, -1)
  }
  head = head.trimEnd()
  return head + note(head.length)
}

/**
 * A teammate wrapper's final text: the report whole when it fits the idle notification, else its first lines
 * and where the rest is. `ref` names the job for codex_result: its agent id, which no other job shares (a
 * name may be suffixed in the record, and codex_result matches names of every session).
 */
export function teammateAnswer(report: string, ref: string): string {
  if (report.length <= TEAMMATE_REPORT_LIMIT && jsonLength(report) <= TEAMMATE_REPORT_JSON_LIMIT) return report
  const note = (shown: number) =>
    `\n\n[First ${shown} of ${report.length} characters: Claude Code cuts a teammate's longer report. codex_result ${ref} reads the whole report until the agent runs again.]`
  return headWithNote(report, note, TEAMMATE_REPORT_LIMIT, TEAMMATE_REPORT_JSON_LIMIT)
}

/**
 * The note Claude Code ends a teammate's result with when it cuts it to its cap: "[result truncated — ask the
 * agent for the rest via SendMessage]", or "[result truncated]" where the agent cannot be messaged; after a
 * line break, at the end of the result.
 */
const ENGINE_CUT_NOTE = /\n\[result truncated(?: \u2014 ask the agent for the rest via \w+)?\]$/

/** A teammate's idle notification as Claude Code writes it to the lead's mailbox: one JSON object; undefined for any other text. */
function idleNotification(text: string): (Record<string, unknown> & { result: string }) | undefined {
  if (!text.trimStart().startsWith('{')) return undefined
  try {
    const frame: unknown = JSON.parse(text)
    if (typeof frame !== 'object' || frame === null || Array.isArray(frame)) return undefined
    const record = frame as Record<string, unknown>
    return record.type === 'idle_notification' && typeof record.result === 'string' ? (record as Record<string, unknown> & { result: string }) : undefined
  } catch {
    return undefined
  }
}

/**
 * Whether a Codex teammate's idle notification, as it reaches the session, carries a result Claude Code cut
 * though the wrapper kept it within IDLE_NOTIFICATION_LIMITS: it ends with Claude Code's note and is not the
 * text the wrapper sent (`sent`, trimmed as Claude Code trims it). A report that itself ends with such a line
 * is the text sent; so is one whose kept text does not end as a part of it would (a delayed notification of
 * another report). Undefined `sent` (the plugin reloaded since): not told.
 */
export function isCutByEngine(text: string, sent: string | undefined): boolean {
  const frame = idleNotification(text)
  const note = frame === undefined ? null : ENGINE_CUT_NOTE.exec(frame.result)
  if (sent === undefined || frame === undefined || note === null || frame.result === sent.trim()) return false
  const kept = frame.result.slice(0, note.index).trimEnd()
  return kept.length > 0 && sent.includes(kept.slice(-200))
}

/**
 * The note Claude Code puts in place of a teammate's result when the results it delivers together pass their
 * budget (16,000 characters in 2.1.337), for the oldest that does not fit: "[result truncated — this drain's
 * results exceeded N characters; ask the agent for it via SendMessage]", without the advice for a teammate
 * that failed, or "[result truncated]" alone when the budget has no room for more; at the end of the result.
 * Its advice, SendMessage, would start a new Codex turn to say again what codex_result reads at once.
 */
const DRAINED_NOTE = /\[result truncated(?: — this drain's results exceeded \d+ characters(?:; ask the agent for it via \w+)?)?\]$/

/** The note this plugin puts in place of DRAINED_NOTE for a Codex teammate's report: `isWhole` when none of it is left. */
export const drainedPointer = (ref: string, isWhole = true): string =>
  `[Claude Code left out ${isWhole ? 'this report' : 'the rest of this report'}: the teammate results it delivered together passed its budget. codex_result ${ref} reads the whole report until the agent runs again.]`

/** One teammate's message in a delivered prompt: `<teammate-message teammate_id="name" …>`, its one-line body, the close. */
const TEAMMATE_MESSAGE = /(<teammate-message teammate_id="([^"]*)"[^>]*>\n)([^\n]*)(\n<\/teammate-message>)/g

/** The teammates whose messages a delivered prompt carries, by the name in teammate_id. */
export const deliveredTeammates = (text: string): string[] =>
  [...new Set([...text.matchAll(TEAMMATE_MESSAGE)].map(match => match[2] as string))]

/**
 * A delivered prompt with each Codex teammate's idle notification whose result Claude Code cut there
 * (DRAINED_NOTE) pointing to codex_result instead, what it kept before the note kept; undefined when nothing
 * changed. `codexJob` gives, for a teammate's name, its Codex job's agent id and the text its wrapper last sent
 * (undefined once the plugin reloaded), or undefined for any other teammate, whose note stays. A result that is
 * the text sent stays, and so does one ending in a bare "[result truncated]" when that text is not known.
 */
export function repointDrainedReports(text: string, codexJob: (teammate: string) => { ref: string; sent: string | undefined } | undefined): string | undefined {
  let isChanged = false
  const repointed = text.replace(TEAMMATE_MESSAGE, (block: string, open: string, teammate: string, body: string, close: string) => {
    const job = codexJob(teammate)
    const frame = job === undefined ? undefined : idleNotification(body)
    const note = frame === undefined ? null : DRAINED_NOTE.exec(frame.result)
    if (job === undefined || frame === undefined || note === null || frame.result === job.sent?.trim()) return block
    if (job.sent === undefined && note[0] === '[result truncated]') return block
    const kept = frame.result.slice(0, note.index)
    isChanged = true
    return open + JSON.stringify({ ...frame, result: kept + drainedPointer(job.ref, kept.trim() === '') }) + close
  })
  return isChanged ? repointed : undefined
}

/** What handedBackTurnId records for the ended turn whose result the wrapper hands back. */
export const handBackKey = (agent: CodexAgent): string => agent.lastTurnId ?? ''

/** Whether the wrapper already handed back the last ended turn: a resumed wrapper waits for a new turn rather than hand it back twice. */
export const isHandedBack = (agent: CodexAgent): boolean =>
  !isLive(agent) && agent.handedBackTurnId != null && agent.handedBackTurnId === handBackKey(agent)

/** A resumed wrapper's answer when no new Codex turn ran for the message that resumed it. */
export const noNewTurn = (agent: CodexAgent): string =>
  `No new Codex turn ran for this message. ${agent.name}'s last result was handed back already; codex_result ${agent.name} reads it again.`

// ------------------------------------------------------------ texts

export function describeAgent(agent: CodexAgent, now: number): string {
  const time = timeOf(agent, now)
  // Finish age omits seconds once at least a minute elapsed; runtime keeps them.
  const timing = isLive(agent) ? (time ? ` ${time}` : '') : time ? `, ran ${time}, finished ${elapsed(agent.turnEndedAt, now).replace(/m \d+s$/, 'm')} ago` : ''
  const doing = isLive(agent) ? agent.activity : (agent.lastTurnStatus ?? agent.status)
  return `${agent.id} ${agent.name} [${agent.model}/${agent.effort}, ${agent.sandbox}, approvals ${agent.approvals}${agent.serviceTier ? `, tier ${agent.serviceTier}` : ''}] ${agent.status}${timing}, ${formatTokens(agent.tokens)}: ${clip(firstLine(doing), 100)}${agent.warning ? ` (warning: ${clip(firstLine(agent.warning), 120)})` : ''}`
}

export const RECENT_FINISHED_MS = 30 * 60_000

/** Whether a job runs or finished within RECENT_FINISHED_MS: list_agents shows it and peers reach it, its wrapper ended or not. */
export const isRecent = (agent: CodexAgent, now: number): boolean => isLive(agent) || agent.turnEndedAt >= now - RECENT_FINISHED_MS

/** codex_list: active and recently finished session jobs, or all with `all`, newest first (`agents` sorted so). */
export function listText(agents: readonly CodexAgent[], sessionId: string, now: number, all = false): string {
  const mine = agents.filter(agent => agent.sessionId === sessionId)
  if (mine.length === 0) return 'No Codex agents in this session. The Agent tool starts one with subagent_type codex:luna, codex:sol, codex:astra or codex:terra.'
  const shown = all ? mine : mine.filter(agent => isLive(agent) || agent.turnEndedAt >= now - RECENT_FINISHED_MS)
  const hidden = mine.length - shown.length
  const notice = `${hidden} older finished jobs hidden; codex_list with all: true lists them. codex_result and SendMessage still reach any of them.`
  if (shown.length === 0) return `No active or recently finished Codex jobs in this session; ${notice}`
  return [...shown.map(agent => describeAgent(agent, now)), ...(hidden > 0 ? [notice] : [])].join('\n')
}

export function resultText(agent: CodexAgent, full: boolean, now: number): string {
  const lines = [describeAgent(agent, now)]
  if (agent.error) lines.push(`Error: ${agent.error}`)
  if (full && agent.digest.length > 0) lines.push('Turn digest:', ...agent.digest.map(line => `  ${line}`))
  lines.push(agent.lastMessage ? `Final message:\n${agent.lastMessage}` : 'No final message yet.')
  return lines.join('\n')
}

// ------------------------------------------------------------ transcript rows

export type ToolName = 'codex_list' | 'codex_result' | 'codex_stop' | 'codex_await'

/** The short task label: the spawn's `description`, else its prompt's first line. */
export const taskLabel = (input: { description?: string; prompt?: string }): string =>
  firstLine(input.description ?? '') || clip(firstLine(input.prompt ?? ''), 80)

/** A tool's result as text: a plugin tool's is a string, or text blocks. */
export function outputText(output: unknown): string {
  if (typeof output === 'string') return output
  if (Array.isArray(output)) return output.map(part => (part as { text?: unknown }).text).filter(text => typeof text === 'string').join('\n')
  if (typeof output === 'object' && output !== null && typeof (output as { text?: unknown }).text === 'string') return (output as { text: string }).text
  return ''
}

/** What goes in a row's parentheses: the verb and the agent addressed. */
export function rowArgs(tool: ToolName, input: Record<string, unknown>): string {
  const verb = tool.slice('codex_'.length)
  return typeof input.id === 'string' && input.id.trim() ? `${verb} ${input.id.trim()}` : verb
}

export const STILL_RUNNING = 'Codex is still running'

/** The row's result line once the call succeeded, read from the model's text: main text and a dim tail. */
export function rowResult(tool: ToolName, text: string): { main: string; dim: string } {
  switch (tool) {
    case 'codex_list': {
      const lines = text.split('\n').filter(line => / \[[^\]]*\] \w+/.test(line))
      if (lines.length === 0) return { main: 'No agents', dim: '' }
      const running = lines.filter(line => /\] (running|starting)\b/.test(line)).length
      return { main: `${lines.length} agent${lines.length === 1 ? '' : 's'} · ${running} running`, dim: '' }
    }
    case 'codex_result': {
      const status = /\] (\w+)/.exec(text)?.[1] ?? 'done'
      const final = /^Final message:\n(.*)$/m.exec(text)?.[1]
      return { main: status === 'idle' ? 'done' : status, dim: final ? ` · ${firstLine(final)}` : '' }
    }
    case 'codex_stop':
      return { main: firstLine(text), dim: '' }
    case 'codex_await':
      return text.startsWith(STILL_RUNNING) ? { main: 'still running', dim: '' } : { main: 'done', dim: ` · ${firstLine(text)}` }
  }
}

/** The footer text while agents run, beside the prompt's hint line; undefined when none run. */
export function runningTail(agents: CodexAgent[]): string | undefined {
  const live = agents.filter(isLive)
  if (live.length === 0) return undefined
  if (live.length > 3) return `${live.length} codex agents running`
  return `codex: ${live.map(agent => `${agent.name} (${aliasOf(agent.model)})`).join(' · ')}`
}

// ------------------------------------------------------------ tool specs

const ID_PARAM = { type: 'string', description: "The agent id (the codex:* agent's agentId) or its name, as codex_list shows them." }

export const TOOL_SPECS: ToolSpec[] = [
  {
    name: 'codex_list',
    description: "List this session's active Codex jobs (codex:* agents) and jobs finished within the last 30 minutes, newest first: model, status and what each is doing. With all=true, list the full history, including restored, interrupted and missing jobs. codex_result and SendMessage still reach hidden jobs.",
    inputSchema: { type: 'object', properties: { all: { type: 'boolean', description: 'List the full session history, including older finished jobs (default false).' } } },
  },
  {
    name: 'codex_result',
    description:
      "Read a Codex job's result: its status and the final message of the last turn. With full=true also a digest of the turn: commands with exit codes, file changes and messages.",
    inputSchema: {
      type: 'object',
      properties: { id: ID_PARAM, full: { type: 'boolean', description: 'Include the turn digest.' } },
      required: ['id'],
    },
  },
  {
    name: 'codex_stop',
    description:
      "Stop a Codex job: interrupt its running Codex turn, or cancel a turn about to start, also when its codex:* agent already ended. Other agents' messages then do not restart it; a SendMessage from the main session does.",
    inputSchema: { type: 'object', properties: { id: ID_PARAM }, required: ['id'] },
  },
  {
    name: 'codex_await',
    description: "Internal to codex:* agents, which call it themselves: blocks until the agent's Codex turn ends. Never call it.",
    inputSchema: { type: 'object', properties: {} },
  },
]

/** The label of the wrapper's own SendMessage row (not sent: the message is). */
export const messageSummary = (text: string): string => `Codex: ${clip(firstLine(text), 60)}`
