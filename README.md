# Atlantis OS

A local AI workspace that runs entirely on your own machine — chat, autonomous agents, multi-step pipelines, and a full code editor, all backed by [Ollama](https://ollama.com) running locally alongside it. No cloud dependency required, no data leaves your machine unless you point it at one yourself.

It's a single-page vanilla HTML/CSS/JS app with a Python stdlib-only server underneath — no build step, no framework, no npm. SQLite is the only datastore and the only IPC between the server and the background worker that executes your agents and pipelines.

**Supported platforms:** macOS, Linux, and Windows.

## Install

Requires Python 3 (no other dependencies — everything else is handled by the installer).

```
git clone git@github.com:ViktorKare/atlantis_os.git
cd atlantis_os
python3 install.py
```

The installer walks you through picking a workspace folder, optionally installs Ollama and code-server for you, generates a local HTTPS cert, and registers Atlantis to start automatically on login. When it's done, Atlantis is already running at `http://localhost:5000`.

Afterwards, use `start`/`stop`/`restart` (`.sh` / `.command` / `.bat`, whichever fits your OS) in the repo root, or the System controls in the Settings tab.

## Features

### Chat
Talk to any installed model, with one-off system questions handled by a dedicated Brain assistant, full history, and quick access to recent pipeline runs.

![Chat](assets/chat.png)

### Agents
Build a roster of purpose-built agents — planner, developer, designer, deployer, and more — each with its own model, system prompt, temperature, and tool access (file system, web, shell, browser).

![Agents](assets/agents.png)

### Pipelines
Chain agents into multi-step pipelines with a PM overseer that reviews output and loops steps back for revision until the work is actually done.

![Pipeline](assets/pipeline.png)

### Built-in code editor
A full Monaco-powered editor with file tree and an integrated chat panel that can explain or discuss the code you're looking at — no need to leave the workspace.

![Code editor](assets/code-editor.png)

### Model library
Browse and install models straight from the Ollama library, with RAM/VRAM-aware fit badges so you know what your hardware can actually run.

![Model selector](assets/model-selector.png)

### Basalt, the GPU engine
On an NVIDIA RTX 50-series (Blackwell) GPU, [Basalt](https://github.com/jesdga95/basalt) runs models several times faster than Ollama. Add it in Settings > Engines (its URL, API key and manager URL) and its models show up in every model picker, marked with their engine and size. To download and switch Basalt models from the Models page, run the small helper next to Basalt:

    python tools/basalt_manager.py --basalt-dir <basalt folder> --config basalt.json \
        --models-dir <models folder> --api-key-file api-key.txt --restart-task Basalt

It listens on port 8081 and needs Basalt's API key for every request. The installer recommends Basalt when it finds such a GPU.

### Host models across your network
Point Atlantis at Ollama instances on other machines on your LAN and route work to whichever host is available — turn your home network into a shared model pool.

![Host models on local network](assets/host-models-on-local-net.png)

---

Built by Viktor Kårefjärd and lots of AI tools.

## Use Atlantis's tools from other MCP clients

`agent/mcp_server.py` serves the agent tools (files, web, shell, browser) over MCP on stdio, with the same argument checks and limits Atlantis agents get. It uses only the standard library. Point an MCP client at it, locally or over ssh:

```json
{
  "command": "ssh",
  "args": ["you@server", "python3", "/path/to/atlantis_os/agent/mcp_server.py",
           "--groups", "files,web", "--root", "/path/to/workspace"]
}
```

- `--groups`: permission groups to expose, from `files`, `web`, `shell`, `browser`. The default is `files,web`.
- `--root`: the folder the file and shell tools are confined to. The default is Atlantis's code-session folder, else your home folder.
- `--read-only`: leaves out `write_file` and `edit_file`.
