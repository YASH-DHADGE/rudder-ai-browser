# Development

## Set up

Load the folder as described in the [README](../README.md#install). There is nothing to build.

After a change, click the reload icon on Rudder's card in `chrome://extensions`, then reopen the
panel. Refresh any page that was already open if you changed `content/page.js`.

**Seeing logs.** Right-click inside the panel and choose **Inspect**. The agent, tools and model
requests all run there.

## Tests

```
npm test
```

This runs the unit tests with Node's built-in test runner. There is nothing to install; they were
last run on Node 22. They cover the safety rules, message conversion for each provider, stream
parsing and key combinations. They don't cover the interface or browser control, so try those by
hand in Chrome.

## Add a tool

Add an entry to `TOOLS` in `lib/tools.js`. The model and the interface pick it up automatically.

```js
get_selection: {
  description: 'Text the user has selected on the page.', // the model reads this
  params: {},                                             // JSON Schema properties
  label: () => 'Read selection',                          // shown in the step list
  run: async (b) => {
    const tab = await b.page();                           // checks the block list
    const text = await b.call('selection');               // a method in content/page.js
    return { text: b.wrap(tab, text || '[Nothing selected]') };
  },
},
```

Rules to follow:

- Call `b.page()` first. It refuses blocked and restricted pages.
- Call `b.authorize()` before anything that changes a page.
- Wrap page content with `b.wrap()`, which marks it as untrusted.
- Throw `ToolError` with advice the model can act on.
- Set `page: true` on large results so old ones can be dropped.

Add an icon for it to `TOOL_ICONS` in `sidepanel.js`.

## Add a provider

If it has an OpenAI-style API, add it to `PROVIDERS` in `lib/config.js` and add an empty entry to
`DEFAULT_SETTINGS.keys`:

```js
groq: {
  label: 'Groq',
  baseUrl: 'https://api.groq.com/openai/v1',
  keyUrl: 'https://console.groq.com/keys',
  fallbackModels: [],
  prefer: [/./], // the first match in the model list becomes the default
},
```

Put any special message handling in `buildMessages()` in `lib/llm.js`, with a test.

## Change the safety rules

They are in `lib/policy.js`, and `tests/policy.test.js` lists what must and must not need approval.
Add a case there for every change.

## Troubleshooting

| Problem | Fix |
|---|---|
| "Rejected the request. Check your API key" | Check the key in Settings. For Ollama, set `OLLAMA_ORIGINS` (see the README). |
| "Rate limit was reached" | Wait, or switch model. Free tiers allow few requests, and each step uses one. |
| "Another debugger is using this tab" | Close other tools that are debugging the tab. |
| "Another extension has a frame open in this page" | Close that extension's popup, or turn it off for the site. |
| "This page can't be read or controlled" | Chrome doesn't allow extensions on `chrome://` pages or the Web Store. |
| A site is blocked and shouldn't be | Edit **Blocked sites** in Settings. The word `bank` blocks every address containing it. |
| Settings and chats are gone | Chrome ties them to the folder path. Moving the folder starts fresh. |
| The task stops when the panel closes | This is intended. Keep the panel open while it works. |
