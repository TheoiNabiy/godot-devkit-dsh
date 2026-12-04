// Manual end-to-end probe against a running instance. Not part of the unit
// suite: it needs a game started with the bridge (node test/probe.mjs <port>).
// Pass the port godot_run reported; instances are per project now.
// Exercises every verb over real TCP and prints each response.
import { request, waitUntilReady } from '../src/bridge.js'

const port = Number(process.argv[2] || 9090)
const ready = await waitUntilReady(port, 15000)
console.log(`port ${port} ready: ${ready}`)
if (!ready) {
  console.log('start an instance first: godot_run { background: true }')
  process.exit(1)
}

const calls = [
  ['ping', {}],
  ['tree', { depth: 4, max_nodes: 60 }],
  ['tree', { filter: 'label' }],
  ['eval', { code: 'return get_tree().root.get_child_count()' }],
  ['eval', { code: 'return get_tree().current_scene.name' }],
  ['eval', { code: 'this is not gdscript' }],
]

for (const [cmd, params] of calls) {
  const response = await request(port, cmd, params, 20000)
  console.log(`${cmd} ${JSON.stringify(params)} -> ${JSON.stringify(response).slice(0, 400)}`)
}
