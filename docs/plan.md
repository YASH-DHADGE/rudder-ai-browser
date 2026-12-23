# Rudder: plan for version 1

The original build plan, kept for reference and for the "Later" list. For how the code works
today, see [architecture.md](architecture.md).

An AI agent in Chrome's side panel that reads pages, controls tabs and does tasks,
using your own Gemini, Mistral or Grok API key.

## Scope

| In v1 | Later |
|---|---|
| Side panel chat with streaming, step list, history | Image/file attachments |
| Gemini, Mistral, Grok, plus any OpenAI-compatible URL | Scheduled tasks, saved shortcuts |
| Read page, find, page text, labelled screenshots | Console/network reading, GIF recording |
| Click, type, keys, select, hover, scroll, navigate | Drag and drop, file uploads |
| Open, switch, list and close tabs in a tab group | Several agents at once |
| Approvals, blocked sites, Stop | Chrome Web Store release |

## Architecture

Manifest V3, plain JavaScript modules, no build step.

```
sidepanel.html/js/css   UI. The agent loop runs here, so closing the panel stops it.
background.js           Opens the panel; releases the debugger if the panel vanishes.
lib/config.js           Name, providers, default settings, storage
lib/llm.js              Streaming client, retries, per-provider message fixes
lib/agent.js            Loop: model -> tools -> model, with step cap and loop detection
lib/tools.js            Tool definitions and what each one does
lib/policy.js           Safety rules (pure functions, unit tested)
lib/cdp.js              chrome.debugger: real mouse/keyboard input, screenshots, dialogs
lib/markdown.js         Renders replies without innerHTML
content/page.js         Injected on demand: page outline, element refs, glow border
```

## How the AI sees and acts

1. `read_page` returns a compact outline: `button "Add to cart" [e12]`.
2. The model acts by ref: `click(ref="e12")`. Clicks are real input via `chrome.debugger`.
3. `screenshot` draws the same refs on the image. For canvas or maps the model can click
   by position on a 0-1000 grid, which is the same for every provider and screen size.

## Safety, enforced in code

- **Ask before acting** (default): approval per site. **Act without asking**: skips that.
- Both modes always confirm sending, buying, deleting, submitting, and clicks inside
  frames that can't be inspected.
- Password, card and one-time-code fields are never read or filled.
- Blocked sites (banks, payments, password managers by default) can't be read or controlled.
- Only tabs in the agent's group can be touched. Only http/https URLs can be opened.
- Page content is marked as untrusted data for the model.

## Known provider quirks to handle

- Gemini: return `extra_content` (thought signatures) unchanged; streamed calls may lack an index.
- Mistral: strict schema, 9-character tool call IDs, images go inside the tool message.
- Grok: some models are text-only, so drop images and continue if they are refused.
- All: 429 retry using the server's delay; drop old screenshots and page dumps to save tokens.

## Verification

1. Unit tests: policy, message conversion, stream parsing.
2. End to end: load the real extension in Chromium against a scripted fake model and test pages.
3. Look at the UI in light and dark at side panel width.
4. Needs you: a run with a real API key.
