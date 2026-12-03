// Claude Code's limits on a teammate's idle notification are not documented: hooks/model.ts copies them
// (IDLE_NOTIFICATION_LIMITS) from the build it was written against. This test reads them from the installed
// Claude Code binary, so a release that changes them fails here instead of cutting reports again.
// CLAUDE_CODE_BINARY names the binary; else `claude` on PATH. Skipped where neither is found.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'

const MARKER = '[result truncated \\u2014 ask the agent for the rest via'
const IDENT = '[A-Za-z_$][\\w$]*'

function claudeBinary() {
  if (process.env.CLAUDE_CODE_BINARY) return process.env.CLAUDE_CODE_BINARY
  try {
    const found = execFileSync(process.platform === 'win32' ? 'where' : 'which', ['claude'], { encoding: 'utf8' }).split('\n')[0]?.trim()
    return found ? fs.realpathSync(found) : undefined
  } catch {
    return undefined
  }
}

/** The plugin's copy: `IDLE_NOTIFICATION_LIMITS = { result: 4_000, frame: 6_608 }` in hooks/model.ts. */
function pluginLimits() {
  const source = fs.readFileSync(path.join(import.meta.dirname, '../hooks/model.ts'), 'utf8')
  const match = /IDLE_NOTIFICATION_LIMITS = \{ result: ([\d_]+), frame: ([\d_]+) \}/.exec(source)
  assert.ok(match, 'hooks/model.ts no longer declares IDLE_NOTIFICATION_LIMITS as this test reads it')
  return { result: Number(match[1].replaceAll('_', '')), frame: Number(match[2].replaceAll('_', '')) }
}

/** Evaluates a minified constant (`Rye`, or `Rye+Ct+XZ+...+1024`) from its `name=expr` declarations near the code. */
function evaluate(window, expression, seen = new Set()) {
  const resolved = expression.replace(new RegExp(IDENT, 'g'), name => {
    assert.ok(!seen.has(name), `${name} is defined in terms of itself`)
    const declaration = new RegExp(`[,; ]${name.replace(/\$/g, '\\$')}=([\\w$+*()\\- ]+?)[,;]`).exec(window)
    assert.ok(declaration, `no declaration of ${name} near the idle notification code`)
    return `(${evaluate(window, declaration[1], new Set([...seen, name]))})`
  })
  assert.match(resolved, /^[\d+*()\- ]+$/, `not plain arithmetic: ${expression}`)
  return Function(`"use strict"; return (${resolved})`)()
}

test('the teammate idle-notification limits match the installed Claude Code', t => {
  const binary = claudeBinary()
  if (!binary || !fs.existsSync(binary)) return t.skip('no Claude Code binary found (set CLAUDE_CODE_BINARY)')
  const bytes = fs.readFileSync(binary)
  const at = bytes.indexOf(MARKER)
  assert.notEqual(at, -1, `${binary} has no "${MARKER}" marker: Claude Code changed how it cuts a teammate's result; check hooks/model.ts IDLE_NOTIFICATION_LIMITS by hand`)
  const window = bytes.subarray(Math.max(0, at - 6_000), at + 6_000).toString('latin1')
  const local = window.indexOf(MARKER)
  const before = window.slice(0, local)

  // The cut: `function gtc(e,n=!0){...let l=oe(r,Rye);...[result truncated — ...`.
  const start = before.search(new RegExp(`function ${IDENT}\\(${IDENT},${IDENT}=!0\\)\\{(?:(?!function ).)*$`, 's'))
  const cut = start === -1 ? null : new RegExp(`${IDENT}\\(${IDENT},(${IDENT}|\\d+)\\)`).exec(before.slice(start))
  assert.ok(cut, "could not find the function that cuts a teammate's result before its marker")
  // The frame: the idle notification's `while(Y.length>gio){...halve the longest field...}`.
  const frame = new RegExp(`\\.length>(${IDENT})\\)${IDENT}=${IDENT}\\(${IDENT}\\);let ${IDENT}=!1;while\\(${IDENT}\\.length>\\1\\)`).exec(window)
  assert.ok(frame, "could not find the loop that halves an oversized idle notification's fields")

  const installed = { result: evaluate(window, cut[1]), frame: evaluate(window, frame[1]) }
  assert.deepEqual(pluginLimits(), installed, `${binary}: update IDLE_NOTIFICATION_LIMITS in hooks/model.ts (and the README) to what this build uses`)
})
