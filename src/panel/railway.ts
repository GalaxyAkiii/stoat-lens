import { tauri } from "./transport";

interface Named {
  id: string;
  name: string;
}

interface Project extends Named {
  environments: Named[];
  services: Named[];
}

interface Target {
  projectName: string;
  environmentId: string;
  environmentName: string;
  services: Named[];
}

export interface RailwayStatus {
  hasToken: boolean;
  tokenKind?: "account" | "project";
  target?: Target;
  connected: boolean;
  error?: string;
}

export interface BridgeStatus {
  port: number;
  connected: number;
  error?: string;
}

const esc = (s: unknown) =>
  String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

/** Server tab setup in the desktop app: token, then which services to stream */
export class RailwaySetup {
  status: RailwayStatus = { hasToken: false, connected: false };
  bridge: BridgeStatus = { port: 0, connected: 0 };
  /** Showing the picker even though something is streaming */
  editing = false;
  private projects?: Project[];
  private projectError?: string;
  private message = "";
  private busy = false;

  constructor(
    el: HTMLElement,
    bar: HTMLElement,
    private onChange: () => void,
  ) {
    const t = tauri()!;
    t.event.listen("railway-changed", () => this.refresh());
    t.event.listen("bridge-changed", () => this.refresh());
    el.addEventListener("submit", (e) => this.submit(e));
    el.addEventListener("change", (e) => this.change(e));
    for (const target of [el, bar]) target.addEventListener("click", (e) => this.click(e));
    this.refresh();
  }

  get streaming(): boolean {
    return !!this.status.target;
  }

  async refresh(): Promise<void> {
    const t = tauri()!;
    [this.status, this.bridge] = await Promise.all([
      t.core.invoke<RailwayStatus>("railway_status"),
      t.core.invoke<BridgeStatus>("bridge_status"),
    ]);
    if (this.status.hasToken && !this.projects && !this.projectError) void this.loadProjects();
    this.onChange();
  }

  private async loadProjects(): Promise<void> {
    try {
      this.projects = await tauri()!.core.invoke<Project[]>("railway_projects");
      this.projectError = undefined;
    } catch (e) {
      this.projectError = String(e);
    }
    this.onChange();
  }

  /** One line for the footer */
  summary(): string {
    const s = this.status;
    if (!s.target) return s.hasToken ? "Railway: not streaming" : "Railway: not connected";
    const state = s.error ? `error, ${s.error}` : s.connected ? "live" : "connecting";
    return `Railway: ${s.target.environmentName} (${state})`;
  }

  /** Slim bar above the Server list while streaming */
  barHtml(): string {
    const s = this.status;
    if (!s.target) return "";
    const services = s.target.services.map((x) => x.name).join(", ");
    const state = s.error ? `<span class="bad">${esc(s.error)}</span>` : s.connected ? `<span class="good">Live</span>` : "Connecting…";
    return (
      `<div class="server-bar">${state}<span>${esc(services)} in ${esc(s.target.projectName)} / ${esc(s.target.environmentName)}</span>` +
      `<span class="spacer"></span><button data-act="edit">Change</button><button data-act="stop">Stop</button></div>`
    );
  }

  html(): string {
    if (!this.status.hasToken) return this.tokenForm();
    return this.picker();
  }

  private tokenForm(): string {
    return `
      <form class="setup" data-form="token">
        <h2>Connect Railway</h2>
        <p class="muted">Logs from your Stoat services will show up here and in the timeline, lined up with what the client was doing.</p>
        <fieldset>
          <label><input type="radio" name="kind" value="account" checked /> Account or workspace token <span class="muted">for any of your projects</span></label>
          <label><input type="radio" name="kind" value="project" /> Project token <span class="muted">for one environment only</span></label>
        </fieldset>
        <input name="token" type="password" placeholder="Paste a Railway token" autocomplete="off" spellcheck="false" required />
        <p class="muted small">Make one in Railway under Account Settings → Tokens, or in a project's Settings → Tokens. It's stored in your system keychain, not in a file.</p>
        <div class="actions"><button class="primary" ${this.busy ? "disabled" : ""}>${this.busy ? "Checking…" : "Connect"}</button></div>
        ${this.message ? `<p class="bad">${esc(this.message)}</p>` : ""}
      </form>`;
  }

  private picker(): string {
    const forget = `<button type="button" data-act="forget" class="link">Use a different token</button>`;
    if (this.projectError) {
      return `<div class="setup"><h2>Railway</h2><p class="bad">${esc(this.projectError)}</p><div class="actions"><button type="button" data-act="retry">Try again</button>${forget}</div></div>`;
    }
    if (!this.projects) return `<div class="setup"><h2>Railway</h2><p class="muted">Loading your projects…</p></div>`;
    if (!this.projects.length) {
      return `<div class="setup"><h2>Railway</h2><p class="muted">This token can't see any projects.</p><div class="actions">${forget}</div></div>`;
    }

    const current = this.status.target;
    const projectId = this.selectedProject ?? this.projects.find((p) => p.name === current?.projectName)?.id ?? this.projects[0].id;
    const project = this.projects.find((p) => p.id === projectId) ?? this.projects[0];
    const env = project.environments.find((e) => e.id === current?.environmentId) ?? project.environments.find((e) => e.name === "production") ?? project.environments[0];
    const picked = new Set(current?.services.map((s) => s.id) ?? project.services.map((s) => s.id));

    const options = (list: Named[], selected?: string) =>
      list.map((x) => `<option value="${esc(x.id)}" ${x.id === selected ? "selected" : ""}>${esc(x.name)}</option>`).join("");

    return `
      <form class="setup" data-form="stream">
        <h2>Stream Railway logs</h2>
        <label class="row-field">Project <select name="project">${options(this.projects, project.id)}</select></label>
        <label class="row-field">Environment <select name="environment">${options(project.environments, env?.id)}</select></label>
        <fieldset class="services">
          <legend>Services</legend>
          ${project.services
            .map((s) => `<label><input type="checkbox" name="service" value="${esc(s.id)}" data-name="${esc(s.name)}" ${picked.has(s.id) ? "checked" : ""} /> ${esc(s.name)}</label>`)
            .join("") || `<p class="muted">No services in this project.</p>`}
        </fieldset>
        <div class="actions">
          <button class="primary">Start streaming</button>
          ${this.streaming ? `<button type="button" data-act="cancel">Cancel</button>` : ""}
          ${forget}
        </div>
        ${this.message ? `<p class="bad">${esc(this.message)}</p>` : ""}
      </form>`;
  }

  private selectedProject?: string;

  private change(e: Event): void {
    const target = e.target as HTMLSelectElement;
    if (target.name === "project") {
      this.selectedProject = target.value;
      this.onChange();
    }
  }

  private async click(e: Event): Promise<void> {
    const act = (e.target as HTMLElement).closest<HTMLElement>("[data-act]")?.dataset.act;
    if (act?.startsWith("docker-")) return;
    const t = tauri()!;
    if (act === "stop") await t.core.invoke("railway_stop");
    if (act === "edit") this.editing = true;
    if (act === "cancel") this.editing = false;
    if (act === "retry") {
      this.projectError = undefined;
      void this.loadProjects();
    }
    if (act === "forget") {
      await t.core.invoke("railway_forget_token");
      this.projects = undefined;
      this.projectError = undefined;
      this.editing = false;
    }
    if (act) await this.refresh();
  }

  private async submit(e: Event): Promise<void> {
    const form = e.target as HTMLFormElement;
    // the Docker form shares this element
    if (form.dataset.form !== "token" && form.dataset.form !== "stream") return;
    e.preventDefault();
    const data = new FormData(form);
    const t = tauri()!;
    this.message = "";

    if (form.dataset.form === "token") {
      this.busy = true;
      this.onChange();
      try {
        await t.core.invoke("railway_set_token", { token: String(data.get("token")), kind: String(data.get("kind")) });
        this.projects = undefined;
        this.projectError = undefined;
      } catch (err) {
        this.message = String(err);
      }
      this.busy = false;
      return this.refresh();
    }

    const project = this.projects?.find((p) => p.id === data.get("project"));
    const env = project?.environments.find((x) => x.id === data.get("environment"));
    const services = [...form.querySelectorAll<HTMLInputElement>('input[name="service"]:checked')].map((i) => ({ id: i.value, name: i.dataset.name! }));
    if (!project || !env || !services.length) {
      this.message = "Pick at least one service.";
      return this.onChange();
    }
    try {
      await t.core.invoke("railway_start", { target: { projectName: project.name, environmentId: env.id, environmentName: env.name, services } });
      this.editing = false;
    } catch (err) {
      this.message = String(err);
    }
    await this.refresh();
  }
}
