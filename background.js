// Kept small on purpose: the agent loop lives in the side panel, because Chrome can
// shut a service worker down in the middle of a long model request.

chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(console.error);

// API keys live in storage.local, so keep content scripts away from it.
chrome.storage.local.setAccessLevel?.({ accessLevel: 'TRUSTED_CONTEXTS' }).catch(console.error);

// Each panel reports the tabs it is controlling. If the panel is closed mid-task, let go
// of those tabs and remove the glow.
chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== 'panel') return;
  let state = { attached: [], glowing: [] };
  port.onMessage.addListener((msg) => (state = msg));
  port.onDisconnect.addListener(() => {
    for (const tabId of state.attached) chrome.debugger.detach({ tabId }).catch(() => {});
    for (const tabId of state.glowing) {
      chrome.scripting
        .executeScript({ target: { tabId }, func: () => globalThis.__rudder?.overlay({ show: false }) })
        .catch(() => {});
    }
  });
});
