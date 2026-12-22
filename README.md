# Browser Replay — agents-dont-test

Record a website test once while an agent explores it. Repeat the captured workflow with JavaScript instead of spending tokens on the same browser task again.

Browser Replay is a local MCP plugin for Claude Code, Codex, and Antigravity. Setup also configures VS Code. It attaches to the **same Chromium browser** used by the testing agent, observes DOM interactions, and exports Playwright JavaScript. Recording and replay require no model, API key, or Ollama instance; your agent can use whichever model its host supports.

## Install in a checkout

Requires Node.js 20+ and Chromium installed through Playwright:

```sh
npm ci
npm run setup -- --install-browser
```

`npm ci` and setup support `NODE_ENV=production`. Setup launches Chromium headlessly to check both its binary and system libraries before writing configurations. `--install-browser` installs the matching Playwright Chromium release first; omit the flag when the browser is already installed. Downloads happen during this explicit setup step, not every npm install.

On Linux machines missing browser libraries, use `npx playwright install --with-deps chromium`.

Setup merges a `browser-replay` MCP entry into these project files, preserving other servers and backing up changed configurations:

| Host | Configuration |
| --- | --- |
| Claude Code | `.mcp.json` |
| Codex CLI / IDE extension | `.codex/config.toml` |
| Antigravity | `.agents/mcp_config.json` |
| VS Code | `.vscode/mcp.json` |

It installs the recording workflow skill into `.agents/skills` and `.claude/skills`. Restart the host or reload its MCP servers. Host trust and MCP enablement settings still apply. To configure another project, run `npm run setup -- /absolute/path/to/project`. Keep this checkout in place: setup writes absolute paths to its server and to the target project's `recordings` directory. Run setup again after moving it. Existing JSONC configs are normalized to JSON; their original contents are backed up beside them.

This uses the documented [Codex MCP configuration](https://developers.openai.com/codex/mcp), [Claude plugin format](https://code.claude.com/docs/en/plugins-reference), and [Antigravity workspace MCP configuration](https://antigravity.google/docs/mcp). Host UI activation must be verified on the machine running those applications.

The plugin source lives in `plugins/browser-replay`, with Claude and Codex manifests and a bundled skill. Claude can also load the source plugin with `claude --plugin-dir ./plugins/browser-replay` after dependencies are installed. Prefer project setup for Codex because it uses absolute paths and does not depend on host-specific plugin-cache behavior. Do not enable both installation modes in the same host. Marketplace publication is not required.

## Record a task

Start a Chromium browser that exposes a local debugging endpoint:

```sh
npm run browser
# For a machine without a display:
HEADLESS=1 npm run browser
```

The default endpoint is `http://127.0.0.1:9222`; use `CDP_PORT` to choose a different port. Configure your agent's browser tool to connect to this browser too. An existing Chromium instance with a CDP endpoint also works. Keep its debugging port on localhost.

Ask your agent:

> Record the checkout test using browser-replay at http://127.0.0.1:9222, verify the confirmation message, then export the replay.

The agent follows this sequence:

1. `record_start({"name":"checkout","endpoint":"http://127.0.0.1:9222"})`
2. Use its normal browser tools to perform the task. Capture continues between tool calls, including human interaction with that browser.
3. `record_status({})` to inspect page IDs and confirm events are accumulating.
4. `record_assert_text({"page":0,"selector":"[data-testid=confirmation]","text":"Order received"})` to save a verified outcome check.
5. `record_stop({})` to export the script and disconnect. The external browser stays open.

Only start one recorder for a given task. Start before navigating to the website. By default, the selected browser context's existing tabs, new tabs, frames and popups are observed. Other browser contexts are not captured. The recorder cannot watch a host's isolated browser if that host does not expose its debugging endpoint.

Without `endpoint`, `record_start` launches a new isolated browser, optionally with `url` and `headless:false`. This mode is useful for manual recording; an agent using another browser will not be observed.

## Replay without an agent

`record_stop` returns paths for three artifacts under `recordings/`:

- `.jsonl`: incremental raw event journal, useful if a session is interrupted.
- `.json`: normalized events, required environment variable names, and capture errors.
- `.mjs`: runnable JavaScript with Playwright's locator auto-waiting and browser cleanup.

```sh
node recordings/checkout-<session-id>.mjs
# Show the browser during replay:
HEADLESS=0 node recordings/checkout-<session-id>.mjs
```

Run scripts from this checkout, where Playwright is installed. When moving a script to another project, install `playwright` there and install its Chromium browser. Replays launch a fresh browser context. Configure authentication/fixtures in the script when the original session depended on existing login state. A replay repeats actions and their side effects; assertions must be added for it to verify outcomes.

Password inputs, fields marked `data-replay-secret`, and inputs whose names/IDs indicate credentials become required environment variables, such as `REPLAY_SECRET_1`. Sensitive query parameters become separate `REPLAY_URL_SECRET_*` variables. Supply those variables through your environment or secret manager. Missing values fail with the variable name. No secret values are printed by the recorder. Ordinary form values, text assertions, URL paths/fragments, and selectors remain in recordings; automatic redaction is not a complete sensitive-data detector. Output directories and files use restrictive creation permissions and are gitignored.

## Validate a recording and check outcomes

New exports validate the recording and check every required environment variable and upload fixture before launching Chromium. `record_stop` includes a `readiness` summary. Check again without launching a browser using `record_validate({"recordingPath":"/project/recordings/test.json"})`. Inspect `ready`, `errors` and `warnings`. An action-only test or a positional selector generates a warning. Missing inputs, manual steps and capture errors block execution. Validation cannot check whether a running website matches the recording.

Use `record_assert` during recording. It verifies the current page and appends only successful checks. Both recording and replay retry for five seconds by default. Set `timeoutMs` between 1 and 60000 to change that. Existing `record_assert_text` calls retain exact text matching.

```text
record_assert({"page":0,"kind":"contains","selector":"[role=status]","expected":"saved"})
record_assert({"page":0,"kind":"count","selector":"ul li","expected":1})
record_assert({"page":0,"kind":"url","expected":"/#saved"})
```

| Kind | Expected value |
| --- | --- |
| `text`, `contains`, `value` | Exact inner text, substring or input value |
| `visible`, `hidden` | Omit `expected`. Hidden includes an absent target |
| `checked`, `enabled` | Boolean |
| `count` | Nonnegative integer |
| `url` | Absolute HTTP(S) URL or exact path including search and fragment. Omit `selector` |

## Capture controls

- `record_pause({})` ignores interactions until `record_resume({})`. Resume synchronizes open tabs and changed URLs. It cannot reconstruct form or login state changed during the pause. Stopping while paused is supported.
- `record_recover({"journal":"/project/recordings/test.jsonl"})` exports an interrupted journal to new files. A partial last line sets `truncated`. Malformed earlier lines stop recovery. Review the recovered steps before replay.
- Limit `record_start` with `tabs:[0,1]` for zero-based page IDs and `domains:["app.example.org"]` for exact hostnames, including frames. Omit filters for all tabs and domains. Filters control event collection, not where the browser may navigate.
- Configure `sensitiveFields:["memberId"]` for exact field names or IDs and `sensitiveParams:["ticket"]` for case-insensitive query keys. Mark sensitive controls with `data-replay-secret`. Supply a string for a private select, a JSON array of strings for a multiple select and `true` or `false` for a private checkbox.
- Set `fileUploads:true` to capture a single file per input. Supply the fixture path in the reported `REPLAY_FILE_N` variable. The recording omits file paths and contents. Set `dialogPolicy:"accept"` or `"dismiss"` to handle JavaScript dialogs during capture and replay. Accepting a prompt uses its default response. Unconfigured uploads and dialogs block replay.

The recorder captures clicks, text and contenteditable input, selections, checkbox/radio state, Enter/Tab/Escape/arrow keys with modifiers, scrolling, HTML drag and drop in the same document, navigation, frames, popups, page closure and explicit assertions. Adjacent typing and scroll events are consolidated. It favors unique test IDs and stable attributes, skips common generated IDs and saves exact role/name and label alternatives where available. Replay reports fallback use and fails on ambiguous alternatives. Open shadow roots are supported.

Chromium navigation signals and preceding actions distinguish renderer-initiated URL checkpoints from direct navigation. Review unusual redirects, cross-domain transitions and application-specific routing. Arbitrary JavaScript evaluations, API-only requests, browser chrome, native dialogs, hover-only flows, canvas internals, closed shadow roots and filesystem effects still need manual handling.

## Suites, parameters and reports

Run one or more trusted JSON recordings from the checkout. The runner executes recorded checks. For additional assertions added directly to a JavaScript export, including Flash enrichment, run that script with Node.

```sh
npm run replay -- recordings/checkout.json recordings/search.json
npm run replay -- recordings/checkout.json --data customers.json --base-url http://127.0.0.1:4173
npm run replay -- recordings/checkout.json --screenshot --trace
```

Use `{{customer}}` in ordinary fill values, selected options and string assertion expectations. Supply a JSON object or an array such as `[{"customer":"Ada"},{"customer":"Grace"}]`. Store credentials in the environment. The optional base URL replaces the first recorded origin in matching navigations and absolute URL checks. Every case and row is checked before the first browser launches. Runs execute sequentially in fresh contexts with a two-minute limit per case. Failure returns a nonzero exit code.

Each run writes `report.json`, `report.html`, `junit.xml` and individual step reports under `.browser-replay/runs/<id>/`. Set `--output` to choose another parent. The reports include timings, fallback use and failure categories. For a standalone export set `REPLAY_REPORT_DIR` and optionally `REPLAY_SCREENSHOT=1` or `REPLAY_TRACE=1`. Keep artifacts private. Screenshots, traces and visual comparisons are opt-in and may expose page data and credentials.

For visual regression tests run once with `--approve-baseline` to save or replace the final full-page screenshot of the last open tab. Use `--visual` to compare against it. Missing or different PNGs fail the run. Baselines are keyed by recording path and dataset index under `.browser-replay/baselines` or `--baselines`. Keep the environment, paths and dataset order stable. Review changes before replacing a baseline.

## Local dashboard

Run `npm run dashboard` and open [the dashboard](http://127.0.0.1:4174). Override `PORT` or `BROWSER_REPLAY_OUTPUT` as needed. For a sample, run `npm run demo:enrich -- --record-only` first and keep `npm run demo:serve` running in another terminal.

Search and group recordings, edit display names, parameterize fields, add checks after steps and run selected tests together. Run history shows pass rates, mixed outcomes, failing steps and optional captured artifacts. Dashboard edits live in `.browser-replay/library.json` and apply to dashboard runs only. Original recordings and scripts remain untouched. Use only trusted local recordings and resettable test targets. A replay repeats side effects.

## Add assertions with a Flash subagent

After `record_stop`, enrich an unmodified export with Antigravity's `assertion-enricher`:

```sh
npm run setup
npm run enrich -- recordings/session.mjs recordings/session.json
# Or call the MCP tool:
# record_enrich({"scriptPath":"/project/recordings/session.mjs","recordingPath":"/project/recordings/session.json"})
```

This optional step requires an installed, authenticated [Antigravity CLI](https://antigravity.google/docs/cli/install). Use `BROWSER_REPLAY_AGY=/absolute/path/to/agy` if it is not on PATH. The application must be running, and any `requiredEnv` values from the recording must be available. Existing host command permissions must allow the agent to run Node for its verification; enrichment does not change global permission settings. If an MCP client has a short tool timeout, use the standalone command. Setup gives Codex a 900-second tool timeout.

The registered [agent specification](.agents/agents/assertion-enricher.md) uses `model: flash` and only `view_file`, `replace_file_content`, `write_to_file`, and `run_command`; inherited MCP tools are disabled. The canonical plugin copy is in `plugins/browser-replay/agents/`. Setup installs it in the target workspace. The same specification is selectable through Antigravity's [`--agent` headless option](https://antigravity.google/docs/cli/headless/) and callable as a [custom subagent](https://antigravity.google/docs/subagents?tab=cli). `mainAgent: true` permits the CLI to select it directly, avoiding an extra orchestrator model call. The CLI resolves the `flash` tier; no larger-model fallback is requested.

Enrichment performs these steps:

1. Verify that the script matches its recording; fail without overwriting manually edited tests.
2. Replay the raw script headlessly and sample the target DOM after actions. Evidence includes visible status text, list/table counts and items, field values, and URLs. The short sampling window is bounded; absent evidence is not a reason to invent an assertion.
3. Give the agent the recording, action summary, DOM evidence, and a candidate script with numbered insertion slots. File-tool paths are supplied as raw normalized absolute paths on separate lines, with explicit instructions against extra quotation marks. Shell quoting is kept separate. Reported tool permission denials stop the workflow without automatic retries or alternate-tool workarounds. It adds retrying Playwright `expect` assertions for outcomes: confirmation visibility/text, changed items/counts, cleared/persisted inputs, and navigation.
4. Validate that only assertion slots changed, then independently execute `node candidate.mjs` with `HEADLESS=1`. The agent is instructed to verify once too. On failure, supply bounded error output for correction, up to three attempts. Retries cannot remove previously validated matcher types/counts to make failures disappear.
5. Publish only a verified candidate. Keep an original backup, DOM evidence, and attempt report under a private `.assertion-enrichment-*` directory alongside the script. Failure preserves the original and writes diagnostics. A per-script heartbeat lock prevents concurrent enrichment. Active locks refresh every 10 seconds; abandoned `.enrichment.lock` directories recover automatically after 60 seconds without a heartbeat. Locks are released on normal exit. Legacy regular-file locks from older versions have no owner metadata, so they are conservatively recovered after 15 minutes. Do not manually delete an active lock.

Imported recordings are validated before replay, including event types, page references, secret variable declarations, and values used in generated code. The server rejects overlapping recording transitions and permits only one enrichment at a time. `record_status` exposes the recorder phase: `idle`, `starting`, `recording`, `paused` or `stopping`.

MCP request cancellation and server shutdown cancel enrichment; the standalone enrichment commands also handle SIGINT/SIGTERM. Cancellation preserves the original script until publication and releases the session lock. On POSIX, cancellation and timeouts terminate the child process group, including browser descendants; Windows currently terminates only the direct child. A report becomes `verified` only after the script is published. If final report writing fails after publication, the returned result includes a warning; inspect the published script and retained backup before retrying.

`--max-attempts 1` limits model retries; `--workspace /project` selects a different registered workspace. Each agent invocation has a three-minute limit and each replay a one-minute limit. Execution repeats task side effects: the default workflow can run once for observation plus once per agent attempt and once per independent verification (up to seven executions). Use a resettable test application. Assertion checks are additive and cannot rewrite actions, swallow exceptions, or force success. They do not prove that a model inferred the right business requirement; review the resulting diff. Unsupported/manual recording steps fail before enrichment.

Enriched scripts import `expect` from `@playwright/test`, which is included in this plugin's dependencies. Install it alongside Playwright when moving an enriched script to another project. Ordinary DOM text and recording values are available to the selected model; credential controls and known secret environment values are redacted from collected evidence. Recordings, observations, and website content are explicitly treated as untrusted data by the agent prompt.

### Demo

`website/index.html` is a resettable form that adds a submission to a list, clears its fields, shows a confirmation, and updates the URL fragment.

```sh
# Record the demo, invoke the REAL authenticated Flash agent, and verify:
npm run demo:enrich
# Prepare raw artifacts without a model:
npm run demo:enrich -- --record-only
# Serve the demo for replaying saved artifacts:
npm run demo:serve
```

The live demo uses `http://127.0.0.1:4173/` and writes raw, recording, and enriched artifacts into `recordings/demo/`. Use `--port` for a different port when recording; use `BROWSER_REPLAY_DEMO_PORT` when serving. [The checked-in demonstration](examples/enrichment/README.md) identifies how its assertions were produced and how they were verified. Integration tests use a deterministic agent stand-in, run real Chromium replays, and deliberately break the application to verify that added assertions catch a regression. They do not claim to validate Flash output or account authentication.

## Development

```sh
npm test
```

Integration tests run Chromium, record real interactions, execute the exported scripts, and verify the resulting requests. Coverage includes forms, credential redaction, frames, popups, external CDP clients, MCP protocol lifecycle, and configuration preservation. The GitHub Actions workflow in `.github/workflows/test.yml` runs the suite on pushes and pull requests.

Source: `capture.js` installs browser observers; `recorder.js` manages sessions/journals; `generate.js` emits JavaScript; `server.js` exposes the MCP tools. Generated scripts are ordinary files: check useful recordings into your own test suite after reviewing their data and adding assertions.
