import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildPlayArgs, buildRunArgs, classCacheState, classifyRun, parseScriptErrors, resolveProject, scanScripts, summarizeSuite, toRes } from '../src/engine.js'

test('parseScriptErrors reads Godot res:// diagnostics', () => {
  const text = 'res://autoload/bridge.gd:2627 - Parse Error: Unexpected token "name"'
  assert.deepEqual(parseScriptErrors(text), [
    { file: 'autoload/bridge.gd', line: 2627, message: 'Unexpected token "name"' },
  ])
})

test('parseScriptErrors reads debugger "at:" frames', () => {
  const text = 'SCRIPT ERROR: Identifier not found: foo\n\tat: GDScript::reload (res://scripts/a.gd:12)'
  const found = parseScriptErrors(text)
  assert.equal(found.length, 1)
  assert.equal(found[0].file, 'scripts/a.gd')
  assert.equal(found[0].line, 12)
  assert.match(found[0].message, /Identifier not found/)

  const spaced = parseScriptErrors('SCRIPT ERROR: Parse Error: Expected parameter name.\n   at: GDScript::reload (res://bad.gd:3)')
  assert.deepEqual(spaced, [{ file: 'bad.gd', line: 3, message: 'Expected parameter name.' }])
})

test('parseScriptErrors reads dotnet style lines', () => {
  const text = 'GameCore/Time/ClockRules.cs:42: error CS0103: name does not exist'
  const found = parseScriptErrors(text)
  assert.equal(found[0].file, 'GameCore/Time/ClockRules.cs')
  assert.equal(found[0].line, 42)
})

test('parseScriptErrors keeps spaces in res:// and dotnet paths', () => {
  const gd = parseScriptErrors('res://my game/player.gd:12 - Parse Error: Unexpected token')
  assert.deepEqual(gd, [{ file: 'my game/player.gd', line: 12, message: 'Unexpected token' }])

  const dotnet = parseScriptErrors('C:/My Game/Player.cs:42: error CS0103: name does not exist')
  assert.equal(dotnet[0].file, 'C:/My Game/Player.cs')
  assert.equal(dotnet[0].line, 42)
  assert.match(dotnet[0].message, /CS0103/)
})

test('parseScriptErrors deduplicates and ignores noise', () => {
  const line = 'res://a.gd:3 - Parse Error: broken'
  const found = parseScriptErrors(`${line}\n${line}\nGodot Engine v4.7.2\n`)
  assert.equal(found.length, 1)
  assert.deepEqual(parseScriptErrors(''), [])
})

test('toRes converts project-relative paths only', () => {
  assert.equal(toRes('tools/check.gd'), 'res://tools/check.gd')
  assert.equal(toRes('./tools/check.gd'), 'res://tools/check.gd')
  assert.equal(toRes('res://already.gd'), 'res://already.gd')
  assert.equal(toRes('C:\\game\\x.gd'), 'C:\\game\\x.gd')
})

test('buildRunArgs is headless, bounded and passes user args after --', () => {
  const args = buildRunArgs({ project: 'C:/game', script: 'tools/check.gd', frames: 120, args: ['--fast'] })
  assert.deepEqual(args, [
    '--headless',
    '--path',
    'C:/game',
    '--script',
    'res://tools/check.gd',
    '--quit-after',
    '120',
    '--',
    '--fast',
  ])
})

test('buildPlayArgs keeps the window', () => {
  const args = buildPlayArgs({ project: 'C:/game', scene: 'scenes/main.tscn' })
  assert.deepEqual(args, ['--path', 'C:/game', 'res://scenes/main.tscn'])
})

test('resolveProject walks up to project.godot', () => {
  const root = mkdtempSync(join(tmpdir(), 'devkit-'))
  writeFileSync(join(root, 'project.godot'), 'config_version=5\n')
  mkdirSync(join(root, 'scripts', 'deep'), { recursive: true })
  writeFileSync(join(root, 'scripts', 'deep', 'a.gd'), 'extends Node\n')

  const fromDir = resolveProject(join(root, 'scripts', 'deep'), tmpdir())
  assert.equal(fromDir.ok, true)
  assert.equal(fromDir.project, root)

  const fromFile = resolveProject(join(root, 'scripts', 'deep', 'a.gd'), tmpdir())
  assert.equal(fromFile.ok, true)
  assert.equal(fromFile.project, root)

  const missing = resolveProject(join(tmpdir(), 'definitely-not-a-project'), tmpdir())
  assert.equal(missing.ok, false)
})

test('classifyRun names the failure the caller would otherwise guess', () => {
  assert.equal(classifyRun({ exit_code: 0 }).kind, 'ok')
  assert.equal(classifyRun({ exit_code: null, timed_out: true }).kind, 'timeout')
  assert.equal(classifyRun({ exit_code: 3221225477 }).kind, 'crash')
  assert.equal(classifyRun({ exit_code: -1073741819 }).kind, 'crash')
  assert.equal(classifyRun({ exit_code: 1, stderr: 'SCRIPT ERROR: Parse Error: x' }).kind, 'script-error')
  assert.equal(classifyRun({ exit_code: 3 }).kind, 'exit-nonzero')
  assert.equal(classifyRun({ exit_code: null, signal: 'SIGTERM' }).kind, 'signal')
  assert.equal(classifyRun({ exit_code: null, cancelled: true }).kind, 'cancelled')
})

test('classCacheState wants a refresh when a script is newer than the cache', () => {
  const root = mkdtempSync(join(tmpdir(), 'devkit-cache-'))
  writeFileSync(join(root, 'project.godot'), 'config_version=5\n')
  mkdirSync(join(root, '.godot'), { recursive: true })
  const cache = join(root, '.godot', 'global_script_class_cache.cfg')
  writeFileSync(cache, 'list=[]\n')
  writeFileSync(join(root, 'a.gd'), 'class_name A\nextends Node\n')

  const old = new Date(Date.now() - 120000)
  utimesSync(cache, old, old)
  const stale = classCacheState(root)
  assert.equal(stale.needed, true)
  assert.match(stale.reason, /newer script/)

  const now = new Date()
  utimesSync(cache, now, now)
  assert.equal(classCacheState(root).needed, false)

  rmSync(cache)
  assert.equal(classCacheState(root).reason, 'missing')
})

test('classCacheState treats a truncated scan as unknown, not fresh', () => {
  const root = mkdtempSync(join(tmpdir(), 'devkit-cache-'))
  writeFileSync(join(root, 'project.godot'), 'config_version=5\n')
  mkdirSync(join(root, '.godot'), { recursive: true })
  const cache = join(root, '.godot', 'global_script_class_cache.cfg')
  writeFileSync(cache, 'list=[]\n')
  writeFileSync(join(root, 'a.gd'), 'extends Node\n')
  writeFileSync(join(root, 'b.gd'), 'extends Node\n')
  writeFileSync(join(root, 'c.gd'), 'extends Node\n')
  const state = classCacheState(root, { limit: 1 })
  assert.equal(state.needed, true)
  assert.match(state.reason, /scan truncated/)
})

test('scanScripts counts scripts and ignores engine caches', () => {
  const root = mkdtempSync(join(tmpdir(), 'devkit-scan-'))
  writeFileSync(join(root, 'a.gd'), 'extends Node\n')
  writeFileSync(join(root, 'b.cs'), 'class B {}\n')
  mkdirSync(join(root, '.godot'), { recursive: true })
  writeFileSync(join(root, '.godot', 'ignored.gd'), 'extends Node\n')
  const scan = scanScripts(root)
  assert.equal(scan.count, 2)
  assert.equal(scan.truncated, false)
})

test('summarizeSuite reports the first failure without hiding the rest', () => {
  const summary = summarizeSuite([
    { script: 'a.gd', ok: true, exit_code: 0, duration_ms: 5 },
    { script: 'b.gd', ok: false, exit_code: 1, duration_ms: 6 },
    { script: 'c.gd', ok: true, exit_code: 0, duration_ms: 7 },
  ])
  assert.deepEqual(summary, { ok: false, total: 3, passed: 2, failed: 1, first_failure: 'b.gd' })
  assert.equal(summarizeSuite([]).ok, true)
})
