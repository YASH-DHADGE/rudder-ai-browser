# Architecture

Rudder is a Manifest V3 extension written in plain JavaScript modules. There is no build step: the
files in this repository are what Chrome runs.

## The main idea

The model never touches the browser. It can only reply with a request such as "call `click` with
`e12`". Rudder checks the request, carries it out, and sends the result back. This repeats until
the model answers in plain text.

```mermaid
flowchart TD
    U[Your message] --> M[Send chat and tool list to the model]
    M --> R{Reply}
    R -->|Plain text| A[Show the answer and finish]
    R -->|Tool request| P{Safety check}
    P -->|Not allowed| M
    P -->|Needs approval| Q[Ask you]
    Q -->|Decline| M
    Q -->|Allow| D[Act in the browser]
    P -->|Fine| D
    D -->|Result| M
```

## Files

| File | Job |
|---|---|
| `sidepanel.html`, `.css`, `.js` | Interface: chat, approvals, settings, history |
| `background.js` | Opens the panel, and cleans up if it is closed mid-task |
| `lib/agent.js` | The loop above, the system prompt, step limit and repeat detection |
| `lib/tools.js` | The 16 tools: definitions, checks and actions |
| `lib/policy.js` | Safety rules, as pure functions |
| `lib/llm.js` | Streaming, retries, and message fixes for each provider |
| `lib/cdp.js` | Mouse, keyboard, screenshots and dialogs through `chrome.debugger` |
| `lib/config.js` | Providers, default settings, default block list |
| `lib/markdown.js` | Shows replies without using `innerHTML` |
| `content/page.js` | Added to pages when needed: outline, refs, glow, screenshot labels |

**Why does the loop run in the side panel?** Chrome can shut down an extension's service worker
during a long model request. The panel stays alive while it is open, and closing it is a clear way
to stop.

## How Rudder sees a page

`read_page` turns the page into an outline. Each control gets a **ref**, such as `e3`:

```
main:
  heading1 "Test Shop"
  Welcome to our shop. Price is $42.
  search:
    searchbox "Search products" [e3]
    button "Search" [e4]
  textbox "Password" [e6] (private field: the user must fill this in)
```

- A ref stays with its element until the element leaves the page. After that, the model is told to
  read the page again.
- Controls inside embedded frames include the frame's ID, as in `f3e1`.
- Shadow DOM is included. Hidden elements are left out.
- The outline is cut at 15,000 characters, plus up to 4,000 for each of the five largest frames.
  `find` searches the whole page.

`screenshot` captures the visible area with the same refs drawn on the controls. Where there is no
control to label, such as on a map or canvas, the model clicks by position on a 0-1000 grid. The
grid is the same for every screen size and provider.

## How Rudder acts

1. Find the element and scroll it into view.
2. Check that nothing covers it. If something does, tell the model what.
3. Apply the safety rules and ask for approval if needed.
4. Find the element again, because the page may have changed while you were deciding.
5. Send real mouse or keyboard input through `chrome.debugger`.
6. Wait for any page load, then report. If the URL changed, the new page's outline is included,
   which saves a model call.

Two cases use page events instead of real input: elements inside frames from another site, and
native controls such as dropdowns and date pickers.

## Tools

| Tool | Purpose |
|---|---|
| `read_page` | Outline of the page or of one section |
| `find` | Search the page for text or controls |
| `get_page_text` | Main text of an article, in parts if long |
| `screenshot` | Labelled image of the visible area |
| `click` | Click by ref or position; double and right click |
| `type` | Fill a field, with optional append or Enter; sets dates and times |
| `press_key` | Press a key or combination |
| `select_option` | Choose from a native dropdown |
| `hover` | Point at an element |
| `scroll` | Scroll the page or an area inside it |
| `navigate` | Go to a URL, back, forward or reload |
| `open_tab`, `list_tabs`, `switch_tab`, `close_tab` | Manage tabs |
| `wait` | Wait up to 30 seconds |

All tools except the tab tools act on the current tab.

## Talking to the model

Every provider is called through its OpenAI-style `/chat/completions` endpoint. `buildMessages()`
in `lib/llm.js` handles the differences:

| Provider | Handling |
|---|---|
| Gemini | Sends back the `extra_content` attached to tool calls (thought signatures). Copes with streamed calls that have no index. |
| Mistral | Uses 9-character tool call IDs, puts images inside the tool result, and leaves out unknown fields. |
| Grok | Prefers `grok-4.6`, because xAI lists 4.7 as text-only. |
| Any | If a model refuses images, screenshots are turned off for it and the task continues. |

**Keeping requests small.** Every step resends the chat. Rudder keeps the newest two screenshots
and about 60,000 characters of page content, and replaces older ones with a short note. Above about
400,000 characters in total, it drops the oldest turns.

**Retries.** Rate limits, server errors and lost connections are retried up to four times, using
the server's suggested delay if it gives one. A used-up daily quota is reported straight away.

**Getting stuck.** A task pauses after 40 model calls (you can change this in Settings). Repeating
the same step with the same result first earns the model a warning, then stops the task.

## Stored data

Everything is in `chrome.storage.local`, which web pages and content scripts can't read.

| Key | Contents |
|---|---|
| `settings` | API keys, chosen model, mode, allowed and blocked sites, limits |
| `chats` | The last 30 chats, without screenshots and with long tool results shortened |
