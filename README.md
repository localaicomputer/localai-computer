# localai-computer

Can your machine run that local AI model? One command checks your GPU or Mac against [localai.computer](https://localai.computer)'s open data (CC BY 4.0). The same package is an MCP server, so Claude, Cursor and other agents can ask too.

[![Will it run?](https://localai.computer/will-it-run.svg)](https://huggingface.co/spaces/localai4/llm-vram-calculator)

[Try the calculator in your browser](https://huggingface.co/spaces/localai4/llm-vram-calculator) or [compare hardware by model](https://localai.computer/models?utm_source=github&utm_medium=readme&utm_campaign=will-it-run).

No dependencies beyond Node for the terminal command. No telemetry. The only network calls are `GET`s to `https://localai.computer/data/v1/` (override with `LOCALAI_BASE_URL`). Answers are cached on disk for 6 hours (`--no-cache` skips it). Output has no colour codes, so `NO_COLOR` is always respected.

## Terminal

```bash
npx github:localaicomputer/localai-computer                 # detect this machine, list what it runs
npx github:localaicomputer/localai-computer check qwen3 32b # one model
npx github:localaicomputer/localai-computer --gpu "RTX 4090"
npx github:localaicomputer/localai-computer --vram 16       # no GPU name? fit by memory size
npx github:localaicomputer/localai-computer --json
```

The command runs straight from this repository (it builds on first use, which takes a few seconds). To keep it around: `npm install -g github:localaicomputer/localai-computer`, then `localai-computer`.

Detection: macOS `system_profiler` (Apple silicon uses total unified memory); `nvidia-smi` on Linux and Windows, then `lspci`, then PowerShell CIM / `wmic`. A name only matches when it is a confident whole-name match ("RTX 4090 Laptop GPU" is not an "RTX 4090"). Otherwise it says so and judges by memory size only, without speeds. It never guesses a card.

Image, video, speech and OCR models (for example `check "deepseek ocr 2"` or `check "flux 1 dev"`) are answered from memory only: the verdict (fits, runs with offloading, runs by streaming weights, below the published minimum, does not fit), the weights variant and the memory needed (weights plus 2 GB of working room). There is no speed or price for them.

Apple silicon: the site gives no fixed verdict for a chip because usable GPU memory depends on the installed configuration, so the check compares the model's memory with the memory in your Mac, using the site's default (about two thirds) and raised GPU memory limits.

Every answer ends with a localai.computer link for that hardware (`?utm_source=cli`), where the buying options are.

## MCP server

Tools: `can_run`, `recommend_hardware`, `list_models_for_hardware`, `compare_hardware`. Each returns text plus structured content with `source_url` and `as_of`; speeds are labelled `measured` or `estimate`. Links carry `?utm_source=mcp`.

Claude Desktop (`claude_desktop_config.json`):

```json
{ "mcpServers": { "localai": { "command": "npx", "args": ["-y", "github:localaicomputer/localai-computer", "mcp"] } } }
```

Claude Code:

```bash
claude mcp add localai -- npx -y github:localaicomputer/localai-computer mcp
```

Cursor (`~/.cursor/mcp.json`):

```json
{ "mcpServers": { "localai": { "command": "npx", "args": ["-y", "github:localaicomputer/localai-computer", "mcp"] } } }
```

### Try it before installing

[![localai-computer MCP server](https://glama.ai/mcp/servers/localaicomputer/localai-computer/badges/score.svg)](https://glama.ai/mcp/servers/localaicomputer/localai-computer)

The [Glama listing](https://glama.ai/mcp/servers/localaicomputer/localai-computer) shows the server's tools and its quality score, and lets you test it online with [MCP Inspector](https://glama.ai/mcp/inspector).

## Development

```bash
npm install
npm test                  # builds, then runs node:test against fixtures/v1
node scripts/serve-fixtures.mjs 8787   # fixtures at http://127.0.0.1:8787/data/v1/
LOCALAI_BASE_URL=http://127.0.0.1:8787 node dist/src/cli.js
node scripts/make-fixtures.mjs <path to public/data/v1>   # re-copy fixtures from a generated agent API
```

Licence: MIT. Data: CC BY 4.0, cite localai.computer.
