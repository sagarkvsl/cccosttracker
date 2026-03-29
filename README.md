# cccosttracker

Terminal analytics dashboard for tracking [Claude Code](https://docs.anthropic.com/en/docs/claude-code) costs, token usage, and session history.

![Dashboard](https://img.shields.io/badge/TUI-Dashboard-cyan) ![Node](https://img.shields.io/badge/node-%3E%3D18-green) ![License](https://img.shields.io/badge/license-MIT-blue)

## What it does

Reads your local Claude Code session data (`~/.claude/projects/`) and displays a rich terminal dashboard with:

- **Cost tracking** — Total, daily, per-project, per-session costs using official Anthropic API pricing
- **Token analytics** — Input, output, cache write, cache read breakdowns
- **Multi-page dashboard** — 5 interactive pages with charts, tables, and detail popups
- **Real-time monitoring** — Watch active sessions as they generate tokens
- **Per-message accuracy** — Costs attributed to exact days using message timestamps, deduplicated by request ID

## Install

### npm (recommended)

```bash
npm install -g cccosttracker
```

Then run:

```bash
cccost
```

### npx (no install)

```bash
npx cccosttracker
```

### From source

```bash
git clone https://github.com/sagarpuri/cccosttracker.git
cd cccosttracker
npm install
npm start
```

## Dashboard Pages

Navigate with `←→` arrow keys or press `1-5`:

| Page | Key | Description |
|------|-----|-------------|
| **Overview** | `1` | Summary stats, cost trend line chart, top projects, token breakdown |
| **Sessions** | `2` | Full scrollable list of all sessions, Enter for detail popup |
| **Projects** | `3` | Bar chart + detailed table with cost distribution per project |
| **Daily** | `4` | Day-by-day cost analysis, Enter for per-session breakdown with time ranges |
| **Live** | `5` | Real-time monitor of active Claude Code sessions |

### Keyboard shortcuts

| Key | Action |
|-----|--------|
| `←` `→` | Switch pages |
| `↑` `↓` `j` `k` | Scroll lists |
| `Enter` | View details (sessions, daily breakdown) |
| `q` `Esc` | Quit / close popup |
| `1-5` | Jump to page |

## Pricing

Uses official [Anthropic API pricing](https://docs.anthropic.com/en/docs/about-claude/pricing) (March 2026):

| Model | Input | Output | Cache Write (5m) | Cache Read |
|-------|-------|--------|-----------------|------------|
| Claude Opus 4.6 | $5/MTok | $25/MTok | $6.25/MTok | $0.50/MTok |
| Claude Sonnet 4.6 | $3/MTok | $15/MTok | $3.75/MTok | $0.30/MTok |
| Claude Haiku 4.5 | $1/MTok | $5/MTok | $1.25/MTok | $0.10/MTok |

> **Note**: These costs apply to API/pay-per-token billing. If you're on a Claude Max subscription (flat monthly rate), actual charges may differ.

## How it works

1. Scans `~/.claude/projects/` for session JSONL files
2. Parses each message's `usage` object for token counts
3. Deduplicates by `requestId` (JSONL logs multiple entries per API call)
4. Attributes costs to exact days using per-message timestamps
5. Calculates costs using official Anthropic pricing rates

## Requirements

- **Node.js** >= 18
- **macOS** or **Linux** (reads `~/.claude/` directory)
- **Claude Code** installed and used (session data must exist)
- Terminal with 256-color support recommended

## License

MIT
