const stateEl = document.getElementById("state")!;

document.getElementById("settings")!.addEventListener("click", (e) => {
  e.preventDefault();
  chrome.runtime.openOptionsPage();
});

chrome.tabs.query({ active: true, currentWindow: true }).then(([tab]) => {
  if (tab?.id === undefined) return;
  chrome.runtime.sendMessage({ type: "stats", tabId: tab.id }, (s?: { total: number; errors: number; warnings: number }) => {
    if (!s || s.total === 0) {
      stateEl.innerHTML = `<p class="muted">Nothing recorded in this tab. If this is a Stoat page, reload it; otherwise add the site in settings.</p>`;
      return;
    }
    stateEl.innerHTML = `<div class="stats"><span><b>${s.total}</b>events</span><span class="err"><b>${s.errors}</b>errors</span><span class="warn"><b>${s.warnings}</b>warnings</span></div>`;
  });
});
