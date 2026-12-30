# Z_Cut MCP server

Z_Cut speaks the Model Context Protocol, so any app that supports MCP connectors can drive the editor. It is the same bridge as the REST API: every tool call becomes a job for the open editor tab.

- **Endpoint:** `POST https://<site>/api/zcut/mcp` (streamable HTTP, JSON responses, no server-initiated streams). `GET` returns 405.
- **Key:** the link key from the editor (Menu > AI Link). Send `Authorization: Bearer <key>`, or use the URL form `https://<site>/api/zcut/mcp/<key>` for connector screens that only take a URL. **The URL form contains the key: treat it like a password.** "New key" in AI Link cuts off everyone who had the old one.
- **The editor tab must stay open** while a tool runs.
- Protocol versions: 2025-06-18, 2025-03-26, 2024-11-05.

## Tools
| Tool | Does | Read-only |
|---|---|---|
| `zcut_help` | The full guide: commands, properties, effects, presets, curves, graph tools, current layers | yes |
| `zcut_state` | Project JSON with layer and media ids | yes |
| `zcut_run` | `command`+`args`, or `commands: [...]`, or `script`. Everything the editor can do, including compile (pre-compose), keyframes, graph curves, effects, masks, time remap, comp settings, undo | no |
| `zcut_snapshot` | One frame as an image (inline) and a link | yes |
| `zcut_contact_sheet` | A labelled grid of frames as an image | yes |
| `zcut_report` | Cut times, markers and sound levels with plain notes | yes |
| `zcut_short_render` | A short (max 30 s) small MP4 of a range, as a link | yes |
| `zcut_render` | Full export of the work area, as a link | yes |
| `zcut_import` | Import media from a direct link | no |

## Connecting
- **Claude (desktop and others with custom connectors):** add a custom connector with the MCP URL (`.../api/zcut/mcp/<key>`).
- **ChatGPT:** custom MCP connectors need developer mode, and write access depends on the plan (see OpenAI's current help article). Add the same URL.
- **Claude Code / Codex:** add it as a remote HTTP MCP server with the Bearer header.
- Anything else: any MCP client library works; it was tested with the official TypeScript SDK client.

## Notes for a future public plugin
This endpoint authenticates with a per-tab secret key. A public directory plugin needs one address for everyone and a proper sign-in (OAuth) so users approve access; the tools, annotations and result shapes here are meant to carry over unchanged.

## Job history and long jobs
- `zcut_jobs` (and `GET /api/zcut/jobs`, `/api/zcut/jobs/<id>`) lists recent jobs with status running/done/failed/lost, error, result and file link. Keys, file records and the last 50 jobs per key are saved to disk, so a server restart no longer drops them. Jobs that were running at restart show as `lost`; if the editor later reports them, the entry updates.
- Long jobs: pass `wait: false` (MCP) or `"async": true` (HTTP) to get a job id at once, then poll the job.
- The editor sends `POST /api/zcut/editor/ping` every 5 s while it runs a job, so a long export no longer looks offline.
- `GET /api/zcut/busy` (localhost only) tells deploy scripts whether any job is running.
