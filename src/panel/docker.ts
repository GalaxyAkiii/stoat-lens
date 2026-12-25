import { tauri } from "./transport";

export interface DockerStatus {
  containers: string[];
  live: string[];
  error?: string;
}

interface Container {
  name: string;
  image: string;
  state: string;
  status: string;
  project?: string;
}

const esc = (s: unknown) =>
  String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

/** Server tab setup for logs from Docker on this computer */
export class DockerSetup {
  status: DockerStatus = { containers: [], live: [] };
  editing = false;
  private containers?: Container[];
  private listError?: string;
  private message = "";

  constructor(
    el: HTMLElement,
    bar: HTMLElement,
    private onChange: () => void,
  ) {
    tauri()!.event.listen("docker-changed", () => this.refresh());
    el.addEventListener("submit", (e) => this.submit(e));
    for (const target of [el, bar]) target.addEventListener("click", (e) => this.click(e));
    void this.refresh();
  }

  get streaming(): boolean {
    return this.status.containers.length > 0;
  }

  async refresh(): Promise<void> {
    this.status = await tauri()!.core.invoke<DockerStatus>("docker_status");
    this.onChange();
  }

  /** Fetches the container list, called when the picker is about to show */
  load(): void {
    if (this.containers || this.listError) return;
    tauri()!
      .core.invoke<Container[]>("docker_containers")
      .then(
        (list) => {
          this.containers = list;
          this.listError = undefined;
        },
        (e) => (this.listError = String(e)),
      )
      .then(() => this.onChange());
  }

  summary(): string {
    const s = this.status;
    if (!s.containers.length) return "";
    if (s.error) return `Docker: error, ${s.error}`;
    return `Docker: ${s.live.length} of ${s.containers.length} live`;
  }

  barHtml(): string {
    const s = this.status;
    if (!s.containers.length) return "";
    const state = s.error
      ? `<span class="bad">${esc(s.error)}</span>`
      : s.live.length
        ? `<span class="good">Live</span>`
        : `<span class="muted">Waiting for containers</span>`;
    // say which ones are stopped, that's usually why logs went quiet
    const names = s.containers.map((n) => (s.live.includes(n) ? esc(n) : `<span class="muted" title="Not running right now">${esc(n)}</span>`)).join(", ");
    return (
      `<div class="server-bar">${state}<span>Docker: ${names}</span>` +
      `<span class="spacer"></span><button data-act="docker-edit">Change</button><button data-act="docker-stop">Stop</button></div>`
    );
  }

  html(): string {
    this.load();
    const refresh = `<button type="button" data-act="docker-refresh">Refresh</button>`;
    if (this.listError) {
      return `<div class="setup"><h2>Docker</h2><p class="bad">${esc(this.listError)}</p><div class="actions">${refresh}</div></div>`;
    }
    if (!this.containers) return `<div class="setup"><h2>Docker</h2><p class="muted">Looking for containers…</p></div>`;
    if (!this.containers.length) {
      return `<div class="setup"><h2>Docker</h2><p class="muted">Docker is running but there are no containers. Start your Stoat stack with <code>docker compose up</code> and refresh.</p><div class="actions">${refresh}</div></div>`;
    }

    const picked = new Set(this.status.containers.length ? this.status.containers : this.containers.map((c) => c.name));
    const groups = new Map<string, Container[]>();
    for (const c of this.containers) {
      const key = c.project ?? "";
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key)!.push(c);
    }
    const boxes = [...groups]
      .map(
        ([project, list]) =>
          `<fieldset class="services"><legend>${project ? esc(project) : "Other containers"}</legend>` +
          list
            .map(
              (c) =>
                `<label><input type="checkbox" name="container" value="${esc(c.name)}" ${picked.has(c.name) ? "checked" : ""} /> ${esc(c.name)} ` +
                `<span class="muted">${esc(c.image)}</span></label>`,
            )
            .join("") +
          `</fieldset>`,
      )
      .join("");

    return `
      <form class="setup" data-form="docker">
        <h2>Stream Docker logs</h2>
        <p class="muted">From Docker on this computer, whether that's Docker Desktop, OrbStack or Colima. Stopped containers are picked up again when they come back.</p>
        ${boxes}
        <div class="actions">
          <button class="primary">Start streaming</button>
          ${this.streaming ? `<button type="button" data-act="docker-cancel">Cancel</button>` : ""}
          ${refresh}
        </div>
        ${this.message ? `<p class="bad">${esc(this.message)}</p>` : ""}
      </form>`;
  }

  private async click(e: Event): Promise<void> {
    const act = (e.target as HTMLElement).closest<HTMLElement>("[data-act]")?.dataset.act;
    if (!act?.startsWith("docker-")) return;
    if (act === "docker-stop") await tauri()!.core.invoke("docker_stop");
    if (act === "docker-edit") this.editing = true;
    if (act === "docker-cancel") this.editing = false;
    if (act === "docker-refresh" || act === "docker-edit") {
      this.containers = undefined;
      this.listError = undefined;
    }
    await this.refresh();
  }

  private async submit(e: Event): Promise<void> {
    const form = e.target as HTMLFormElement;
    if (form.dataset.form !== "docker") return;
    e.preventDefault();
    this.message = "";
    const containers = [...form.querySelectorAll<HTMLInputElement>('input[name="container"]:checked')].map((i) => i.value);
    try {
      await tauri()!.core.invoke("docker_start", { containers });
      this.editing = false;
    } catch (err) {
      this.message = String(err);
    }
    await this.refresh();
  }
}
