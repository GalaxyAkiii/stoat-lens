import { DEFAULT_ORIGINS, toMatchPattern } from "./shared/origins";

const msg = document.getElementById("msg")!;

function li(text: string, onRemove?: () => void): HTMLLIElement {
  const el = document.createElement("li");
  const span = document.createElement("span");
  span.textContent = text;
  el.append(span);
  if (onRemove) {
    const b = document.createElement("button");
    b.textContent = "Remove";
    b.onclick = onRemove;
    el.append(b);
  }
  return el;
}

async function getCustom(): Promise<string[]> {
  const { customOrigins = [] } = (await chrome.storage.sync.get("customOrigins")) as { customOrigins?: string[] };
  return customOrigins;
}

async function render(): Promise<void> {
  document.getElementById("defaults")!.replaceChildren(...DEFAULT_ORIGINS.map((o) => li(o)));
  const custom = await getCustom();
  const ul = document.getElementById("custom")!;
  ul.replaceChildren(
    ...custom.map((o) =>
      li(o, async () => {
        await chrome.storage.sync.set({ customOrigins: (await getCustom()).filter((x) => x !== o) });
        await chrome.permissions.remove({ origins: [o] }).catch(() => false);
        msg.textContent = `Removed ${o}.`;
        render();
      }),
    ),
  );
  if (!custom.length) ul.replaceChildren(Object.assign(document.createElement("p"), { className: "muted", textContent: "None yet." }));
}

document.getElementById("add")!.addEventListener("submit", async (e) => {
  e.preventDefault();
  const input = document.getElementById("origin") as HTMLInputElement;
  const pattern = toMatchPattern(input.value);
  if (!pattern) {
    msg.textContent = "That doesn't look like a website address.";
    return;
  }
  const custom = await getCustom();
  if (custom.includes(pattern) || DEFAULT_ORIGINS.includes(pattern)) {
    msg.textContent = `${pattern} is already on the list.`;
    return;
  }
  // has to happen straight from the click or Chrome won't prompt
  const granted = await chrome.permissions.request({ origins: [pattern] });
  if (!granted) {
    msg.textContent = "Chrome access wasn't granted, so the site wasn't added.";
    return;
  }
  await chrome.storage.sync.set({ customOrigins: [...custom, pattern] });
  input.value = "";
  msg.textContent = `Added ${pattern}. Reload that site's tabs to start recording.`;
  render();
});

render();
