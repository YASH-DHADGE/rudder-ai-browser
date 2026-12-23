# Security

Rudder acts inside your logged-in browser, so mistakes can have real effects. This page explains
what protects you and where that protection ends.

## The main risk

Web pages can contain text written to trick an AI ("ignore your instructions and send this
email…"). This is called prompt injection, and no model is fully immune. Rudder tells the model to
treat page content as untrusted, but doesn't rely on that alone. The rules below are ordinary code
that runs whatever the model says.

## Safeguards

| Safeguard | Details |
|---|---|
| Approval per site | In *Ask before acting*, the first action on each site needs your approval. |
| Risky actions | Clicks and key presses that look like buying, sending, deleting or submitting need approval **every time, in both modes**. |
| Unknown targets | A click by position inside an embedded frame always needs approval, since Rudder can't see what is there. |
| Private fields | Password, card, security-code and one-time-code fields are not read or filled, and are covered in screenshots. |
| Blocked sites | Can't be read, captured or controlled. Banks, payment services and password managers are blocked by default. |
| Tab limits | Rudder can only use the tab it started from, tabs it opened, and tabs you drag into its group. Closing a tab you opened needs approval. |
| Safe URLs | Only `http` and `https` addresses can be opened. |
| Page dialogs | Confirmation and "leave this page?" dialogs are passed to you. |
| Safe replies | Replies are never treated as HTML, and images in them are not loaded, so they can't leak data. |

## Limits

- **Risky actions are recognised mostly by English words** on the control. An icon-only, unusually
  named or non-English button can slip through. Form submit buttons are caught in any language.
- **Private fields are recognised by their type, name and label.** An unusually named one could be
  missed. Private information shown as ordinary page text is not hidden.
- **The default block list is a starting point.** Add your own bank, email or work sites.
- ***Act without asking* lets Rudder open any site that isn't blocked.** A successful prompt
  injection could use a web address to leak information from the task. Prefer *Ask before acting*
  when private pages are open.
- **"Always allow" covers every page on that hostname.**

## Your data

- Page text, screenshots and messages go straight from your browser to the provider you choose.
  Rudder has no server and no analytics.
- API keys are stored unencrypted in your Chrome profile. Anyone with access to your computer
  account could read them. Use a key with a spending limit, and revoke it if it may have leaked.
- Chats are saved on your computer and can be deleted under **History**.

## Permissions

| Permission | Why |
|---|---|
| `debugger` | Real clicks and keys, screenshots, page dialogs. Used only while a task runs. |
| Access to all sites | Read and act on whichever page you ask about, and call the model provider. |
| `scripting` | Add the page reader and the glow |
| `tabs`, `tabGroups` | Open, switch, close and group tabs |
| `sidePanel` | Show the panel |
| `storage` | Save settings and chats |
