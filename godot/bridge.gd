# godot-devkit bridge v1
extends Node

## Development-only bridge: one TCP port, newline-delimited JSON, four verbs.
## It is inert in an exported release build, and it never writes to the project.

const VERSION := 1
const DEFAULT_PORT := 9090
const BUSY_TIMEOUT_MS := 30000
const MAX_RESULT_CHARS := 200000

var _server: TCPServer = null
var _client: StreamPeerTCP = null
var _buffer := ""
var _busy := false
var _busy_since := 0


func _ready() -> void:
	process_mode = Node.PROCESS_MODE_ALWAYS
	# A shipped game must never expose this channel, even if the autoload row survived.
	if OS.has_feature("template") and not OS.has_feature("debug"):
		print("godot-devkit: exported build, bridge disabled")
		return
	var requested := DEFAULT_PORT
	var raw := OS.get_environment("GODOT_DEVKIT_PORT")
	if raw.is_valid_int() and int(raw) > 0 and int(raw) < 65536:
		requested = int(raw)
	_server = TCPServer.new()
	var error := _server.listen(requested, "127.0.0.1")
	if error != OK:
		push_warning("godot-devkit: cannot listen on 127.0.0.1:%d (error %d)" % [requested, error])
		_server = null
		return
	print("godot-devkit: bridge on 127.0.0.1:%d" % requested)


func _process(_delta: float) -> void:
	if _server == null:
		return
	if _busy and _busy_since > 0 and Time.get_ticks_msec() - _busy_since > BUSY_TIMEOUT_MS:
		push_warning("godot-devkit: command stuck, releasing the bridge")
		_busy = false
		_busy_since = 0
	if _server.is_connection_available():
		var next := _server.take_connection()
		if next != null:
			if _client != null:
				_client.disconnect_from_host()
			_client = next
			_buffer = ""
	if _client == null:
		return
	_client.poll()
	var status := _client.get_status()
	if status != StreamPeerTCP.STATUS_CONNECTED:
		_client = null
		_buffer = ""
		_busy = false
		return
	var available := _client.get_available_bytes()
	if available <= 0:
		return
	var chunk := _client.get_data(available)
	if chunk[0] != OK:
		return
	_buffer += (chunk[1] as PackedByteArray).get_string_from_utf8()
	while _buffer.find("\n") >= 0:
		var newline := _buffer.find("\n")
		var line := _buffer.substr(0, newline).strip_edges()
		_buffer = _buffer.substr(newline + 1)
		if line.is_empty():
			continue
		if _busy:
			_send({"id": null, "ok": false, "error": "bridge busy with a previous command"})
			continue
		_busy = true
		_busy_since = Time.get_ticks_msec()
		_run(line)


func _run(line: String) -> void:
	var request: Variant = JSON.parse_string(line)
	if typeof(request) != TYPE_DICTIONARY:
		_send({"id": null, "ok": false, "error": "request must be a JSON object"})
		_busy = false
		return
	var id: Variant = request.get("id", null)
	var command := String(request.get("cmd", ""))
	var params: Dictionary = request.get("params", {}) if typeof(request.get("params")) == TYPE_DICTIONARY else {}
	var response: Dictionary = await _dispatch(command, params)
	response["id"] = id
	_send(response)
	_busy = false
	_busy_since = 0


func _dispatch(command: String, params: Dictionary) -> Dictionary:
	match command:
		"ping":
			return {"ok": true, "result": _describe()}
		"eval":
			return await _cmd_eval(params)
		"tree":
			return _cmd_tree(params)
		"shot":
			return await _cmd_shot(params)
		_:
			return {"ok": false, "error": "unknown command: %s" % command}


func _describe() -> Dictionary:
	return {
		"version": VERSION,
		"project": ProjectSettings.globalize_path("res://").trim_suffix("/"),
		"name": String(ProjectSettings.get_setting("application/config/name", "")),
		"fps": Engine.get_frames_per_second(),
	}


func _cmd_eval(params: Dictionary) -> Dictionary:
	var code := String(params.get("code", ""))
	if code.strip_edges().is_empty():
		return {"ok": false, "error": "code is empty"}
	var source := "extends Node\n\nfunc _run():\n" + _indent(code) + "\n"
	var script := GDScript.new()
	script.source_code = source
	var compiled := script.reload()
	if compiled != OK:
		return {"ok": false, "error": "compile failed (error %d); fix the snippet and retry" % compiled}
	var runner := Node.new()
	runner.set_script(script)
	runner.process_mode = Node.PROCESS_MODE_ALWAYS
	add_child(runner)
	var result: Variant = null
	if runner.has_method("_run"):
		result = await runner._run()
	runner.queue_free()
	return {"ok": true, "result": _jsonify(result, 0)}


func _cmd_tree(params: Dictionary) -> Dictionary:
	var depth := int(params.get("depth", 3))
	if depth <= 0:
		depth = 3
	var limit := int(params.get("max_nodes", 400))
	if limit <= 0:
		limit = 400
	var filter := String(params.get("filter", "")).to_lower()
	var budget := [limit]
	var root := get_tree().root
	var node := _tree_node(root, depth, filter, budget)
	if node.is_empty():
		return {"ok": false, "error": "no node matched the filter"}
	node["truncated"] = budget[0] <= 0
	return {"ok": true, "result": node}


func _tree_node(node: Node, depth: int, filter: String, budget: Array) -> Dictionary:
	if budget[0] <= 0:
		return {}
	budget[0] -= 1
	var entry := {
		"name": String(node.name),
		"class": node.get_class(),
		"children": [],
	}
	if node is CanvasItem:
		entry["visible"] = (node as CanvasItem).visible
	if not filter.is_empty():
		var self_match := filter in String(node.name).to_lower() or filter in node.get_class().to_lower()
		if not self_match:
			entry["context"] = true
	if depth > 0:
		for child in node.get_children():
			var sub := _tree_node(child, depth - 1, filter, budget)
			if not sub.is_empty():
				entry["children"].append(sub)
	if not filter.is_empty() and entry.get("context", false) and entry["children"].is_empty():
		return {}
	entry.erase("context")
	return entry


func _cmd_shot(params: Dictionary) -> Dictionary:
	var target := String(params.get("path", ""))
	if target.is_empty():
		return {"ok": false, "error": "path is empty"}
	# The dummy renderer has no viewport texture; asking it would only print an engine error.
	if DisplayServer.get_name() == "headless":
		return {"ok": false, "error": "no viewport in a headless run; start the game with a window to capture frames"}
	# Read the viewport after the frame has actually been drawn; reading during
	# _process can return the previous (or a blank) frame.
	await RenderingServer.frame_post_draw
	var texture := get_viewport().get_texture()
	if texture == null:
		return {"ok": false, "error": "no viewport texture (headless or before the first frame)"}
	var image := texture.get_image()
	if image == null or image.get_width() <= 0:
		return {"ok": false, "error": "the viewport produced no image"}
	var error := image.save_png(target)
	if error != OK:
		return {"ok": false, "error": "save_png failed (error %d) for %s" % [error, target]}
	return {"ok": true, "result": {"path": target, "width": image.get_width(), "height": image.get_height()}}


func _send(payload: Dictionary) -> void:
	if _client == null:
		return
	var text := JSON.stringify(payload)
	if text.length() > MAX_RESULT_CHARS:
		payload = {"id": payload.get("id", null), "ok": false, "error": "result exceeds %d characters" % MAX_RESULT_CHARS}
		text = JSON.stringify(payload)
	text += "\n"
	_client.put_data(text.to_utf8_buffer())


func _jsonify(value: Variant, depth: int) -> Variant:
	if depth > 8:
		return "<depth limit>"
	match typeof(value):
		TYPE_NIL, TYPE_BOOL, TYPE_INT, TYPE_FLOAT, TYPE_STRING:
			return value
		TYPE_STRING_NAME, TYPE_NODE_PATH:
			return String(value)
		TYPE_ARRAY:
			var list := []
			for item in (value as Array).slice(0, 200):
				list.append(_jsonify(item, depth + 1))
			return list
		TYPE_DICTIONARY:
			var out := {}
			var count := 0
			for key in value:
				if count >= 200:
					break
				out[str(key)] = _jsonify(value[key], depth + 1)
				count += 1
			return out
		_:
			return str(value)


func _indent(code: String) -> String:
	var lines := code.replace("\r\n", "\n").split("\n")
	var out := PackedStringArray()
	for line in lines:
		out.append("" if line.strip_edges().is_empty() else "\t" + line)
	return "\n".join(out)
