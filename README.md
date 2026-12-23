# Rudder AI Browser

An AI agent in Chrome's side panel. Tell it what you want, and it reads pages, clicks, types and
works across tabs to do it, using your own Gemini, Mistral or Grok API key.

![Rudder asking for approval before it clicks a Buy button](docs/images/hero.png)

*Shown on a demo page. Rudder always asks before clicking something it recognises as a purchase.*

## Features

- **Reads pages** as a compact outline, with labelled screenshots for charts, maps and images
- **Acts with real input**: click, type, press keys, choose options, hover, scroll
- **Works across tabs** and keeps them in their own tab group
- **Your choice of model**: Gemini, Mistral, Grok, or any OpenAI-compatible URL such as Ollama
- **Asks first**: approval per site, plus a confirmation for risky actions
- **Easy to stop**: on the page, in the panel, or with `Esc`
- Streaming replies, chat history, light and dark themes
- Plain JavaScript: no framework, no build step, no dependencies

## Install

You need Chrome 120 or later.

1. Download the code: `git clone https://github.com/YASH-DHADGE/rudder-ai-browser.git`
2. Open `chrome://extensions` and turn on **Developer mode** (top right).
3. Click **Load unpacked** and choose the `rudder-ai-browser` folder.
4. Click the Rudder icon in the toolbar, or press `Alt+R`.
5. In **Settings**, paste an API key and click **Save**.

| Provider | Get a key |
|---|---|
| Gemini | [aistudio.google.com](https://aistudio.google.com/apikey) |
| Mistral | [console.mistral.ai](https://console.mistral.ai/api-keys) |
| Grok | [console.x.ai](https://console.x.ai) |

> Chrome ties an unpacked extension's saved data to its folder path. If you move or rename the
> folder, load it again and re-enter your key.

### Using Ollama

1. Set the environment variable `OLLAMA_ORIGINS=chrome-extension://*` and restart Ollama.
   Without it, Ollama refuses requests from extensions.
2. In Rudder's settings, put `http://localhost:11434/v1` under **Custom** and click **Save**.

Pick a model that supports tool calling, and vision if you want screenshots.

## Use

Open a page and ask. For example:

- "Summarize this page"
- "Compare the hubs on this page in a table"
- "Search for flights to Goa next Friday and list the three cheapest"

![Rudder's side panel in light and dark themes, and its settings](docs/images/panel.png)

**Tabs.** Rudder starts from the tab you are looking at. The tabs it uses go in a "Rudder" tab
group, and it can't touch any others. Drag a tab into the group to share it.

**Modes.** *Ask before acting* asks once per site. *Act without asking* skips that. Both still
confirm actions that look like sending, buying, deleting or submitting.

**Stopping.** Use the button on the page, the button in the panel, or `Esc` in the panel. Closing
the panel also stops the task.

**The debugging bar.** Chrome shows "started debugging this browser" while Rudder works. That is
how it sends real clicks and keys. Pressing **Cancel** on it stops the task.

## Privacy and safety

- Page text and screenshots are sent to the provider you choose. Free tiers may use them for
  training, so check the provider's terms.
- There is no Rudder server and no analytics.
- API keys are stored **unencrypted** in your Chrome profile.
- The safeguards lower the risk but don't remove it. **Watch Rudder on anything important.**

Read [docs/security.md](docs/security.md) for what is protected and what isn't.

## Status

Version 0.1.0, an early release. It has been tested in Chromium with a scripted model and with a
local Ollama model. The Gemini, Mistral and Grok connections follow each provider's documentation
but have not been tested with live keys yet.

Not supported yet: file uploads, drag and drop, attachments, scheduled tasks.

## Documentation

| Document | What it covers |
|---|---|
| [Architecture](docs/architecture.md) | How it works, file by file |
| [Security](docs/security.md) | Safeguards, their limits, and permissions |
| [Development](docs/development.md) | Tests, adding tools and providers, troubleshooting |
| [Plan](docs/plan.md) | The original plan and ideas for later |
