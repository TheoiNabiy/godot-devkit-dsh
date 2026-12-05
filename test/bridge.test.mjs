import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BRIDGE_MARKER, BRIDGE_RELATIVE, BRIDGE_AUTOLOAD, ensureBridge, evalResult, registerAutoload } from '../src/bridge.js'
import { samePath } from '../src/instance.js'

function project(files = { 'project.godot': 'config_version=5\n\n[application]\n\nconfig/name="demo"\n' }) {
  const root = mkdtempSync(join(tmpdir(), 'devkit-'))
  for (const [name, content] of Object.entries(files)) writeFileSync(join(root, name), content)
  return root
}

test('ensureBridge installs the script and the autoload row', () => {
  const root = project()
  const result = ensureBridge(root)
  assert.equal(result.status, 'installed')
  assert.equal(result.autoload, true)
  const script = readFileSync(join(root, BRIDGE_RELATIVE), 'utf8')
  assert.equal(script.split('\n', 1)[0].trim(), BRIDGE_MARKER)
  assert.match(readFileSync(join(root, 'project.godot'), 'utf8'), new RegExp(`${BRIDGE_AUTOLOAD}="\\*res://${BRIDGE_RELATIVE}"`))
})

test('ensureBridge is idempotent and upgrades only its own file', () => {
  const root = project()
  assert.equal(ensureBridge(root).status, 'installed')
  assert.equal(ensureBridge(root).status, 'present')
  writeFileSync(join(root, BRIDGE_RELATIVE), `${BRIDGE_MARKER}\n# stale\n`)
  assert.equal(ensureBridge(root).status, 'upgraded')
})

test('ensureBridge refuses to overwrite a foreign file', () => {
  const root = project()
  mkdirSync(join(root, 'addons', 'godot_devkit'), { recursive: true })
  writeFileSync(join(root, BRIDGE_RELATIVE), 'extends Node\n# someone else\n')
  const result = ensureBridge(root)
  assert.equal(result.status, 'foreign')
  assert.match(readFileSync(join(root, BRIDGE_RELATIVE), 'utf8'), /someone else/)
  assert.doesNotMatch(readFileSync(join(root, 'project.godot'), 'utf8'), new RegExp(BRIDGE_AUTOLOAD))
})

test('registerAutoload appends to an existing section without touching other rows', () => {
  const root = project({
    'project.godot': 'config_version=5\n\n[application]\n\nconfig/name="demo"\n\n[autoload]\n\nWorld="*res://autoload/world.gd"\n\n[display]\n\nwindow/size/viewport_width=1920\n',
  })
  assert.equal(registerAutoload(root), true)
  const text = readFileSync(join(root, 'project.godot'), 'utf8')
  const lines = text.split('\n')
  const world = lines.findIndex((line) => line.startsWith('World='))
  const bridge = lines.findIndex((line) => line.startsWith(`${BRIDGE_AUTOLOAD}=`))
  const display = lines.findIndex((line) => line.trim() === '[display]')
  assert.ok(world !== -1 && bridge !== -1 && display !== -1)
  assert.ok(bridge > world && bridge < display)
  assert.equal(registerAutoload(root), true)
  assert.equal(text.split('\n').filter((line) => line.startsWith(`${BRIDGE_AUTOLOAD}=`)).length, 1)
})

test('registerAutoload creates the section when the file has none', () => {
  const root = project({ 'project.godot': 'config_version=5\n' })
  assert.equal(registerAutoload(root), true)
  assert.match(readFileSync(join(root, 'project.godot'), 'utf8'), /\[autoload\]\n\nGodotDevkitBridge=/)
})

test('samePath normalizes separators and follows host case rules', () => {
  if (process.platform === 'win32') {
    assert.equal(samePath('C:\\Game\\Project\\', 'c:/game/project'), true)
    assert.equal(samePath('C:\\Game\\A', 'C:\\Game\\B'), false)
    return
  }
  assert.equal(samePath('/tmp/Game/', '/tmp/Game'), true)
  assert.equal(samePath('/tmp/Game', '/tmp/other'), false)
  if (process.platform === 'darwin') {
    assert.equal(samePath('/tmp/Game', '/tmp/game'), true)
  } else {
    assert.equal(samePath('/tmp/Game', '/tmp/game'), false)
  }
})

test('evalResult returns the unwrapped payload exactly once', () => {
  assert.equal(evalResult({ ok: true, result: 42 }), 42)
  assert.deepEqual(evalResult({ ok: true, result: { answer: 42 } }), { answer: 42 })
  assert.equal(evalResult({ ok: true, result: null }), null)
  assert.equal(evalResult({ ok: true }), null)
})
