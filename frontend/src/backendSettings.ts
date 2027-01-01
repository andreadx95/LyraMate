// Backend settings section of the Settings panel.
// The backend owns these settings (backend/settings.json); this module only
// reads them from GET /settings and sends the changed fields with PATCH /settings.

type BackendSettings = {
  llm: {
    provider: string;
    base_url: string;
    model: string;
    api_key_set: boolean;
    language: string;
    user_name: string;
    assistant_name: string;
    os_context: string;
  };
  stt: { model: string; device: string; language: string; beam_size: number; vad_filter: boolean };
  tts: { voice: string };
};

type SettingsResponse = {
  settings: BackendSettings;
  status: { stt: boolean; llm: boolean; tts: boolean };
  options: {
    llm_providers: string[];
    llm_presets: Array<{ label: string; base_url: string }>;
    whisper_models: string[];
    whisper_devices: string[];
    piper_voices: string[];
  };
  reloaded?: string[];
};

export type SaveResult = { ok: boolean; message?: string };

function el<T extends HTMLElement>(id: string): T {
  return document.getElementById(id) as T;
}

function fillSelect(select: HTMLSelectElement, values: string[], current: string): void {
  select.innerHTML = "";
  const all = values.includes(current) || !current ? values : [current, ...values];
  for (const value of all) {
    const opt = document.createElement("option");
    opt.value = value;
    opt.textContent = value;
    select.appendChild(opt);
  }
  select.value = current;
}

async function readError(response: Response): Promise<string> {
  try {
    const data = await response.json();
    return data.detail || data.error || `HTTP ${response.status}`;
  } catch {
    return `HTTP ${response.status}`;
  }
}

export class BackendSettingsPanel {
  private getApiUrl: () => string;
  private loaded: BackendSettings | null = null;

  private section = el<HTMLElement>("backend-settings");
  private fields = el<HTMLElement>("backend-settings-fields");
  private note = el<HTMLElement>("backend-settings-note");
  private provider = el<HTMLSelectElement>("llm-provider");
  private preset = el<HTMLSelectElement>("llm-preset");
  private baseUrl = el<HTMLInputElement>("llm-base-url");
  private apiKey = el<HTMLInputElement>("llm-api-key");
  private model = el<HTMLInputElement>("llm-model");
  private modelList = el<HTMLDataListElement>("llm-model-list");
  private testBtn = el<HTMLButtonElement>("llm-test-btn");
  private llmLanguage = el<HTMLInputElement>("llm-language");
  private userName = el<HTMLInputElement>("llm-user-name");
  private assistantName = el<HTMLInputElement>("llm-assistant-name");
  private sttModel = el<HTMLSelectElement>("stt-model");
  private sttDevice = el<HTMLSelectElement>("stt-device");
  private sttLanguage = el<HTMLInputElement>("stt-language");
  private ttsVoice = el<HTMLSelectElement>("tts-voice");

  constructor(getApiUrl: () => string) {
    this.getApiUrl = getApiUrl;

    this.preset.addEventListener("change", () => {
      if (this.preset.value) {
        this.baseUrl.value = this.preset.value;
        this.testConnection();
      }
    });
    this.baseUrl.addEventListener("input", () => this.syncPreset());
    this.testBtn.addEventListener("click", (e) => {
      e.preventDefault();
      this.testConnection();
    });
  }

  private setNote(text: string, isError = false): void {
    this.note.textContent = text;
    this.note.classList.toggle("settings-error", isError);
  }

  private syncPreset(): void {
    const url = this.baseUrl.value.trim().replace(/\/+$/, "");
    const match = Array.from(this.preset.options).find((o) => o.value === url);
    this.preset.value = match ? url : "";
  }

  /** Load the settings from the backend. Hides the fields if it is unreachable. */
  async load(): Promise<void> {
    this.loaded = null;
    this.fields.classList.add("hidden");
    this.setNote("Loading backend settings...");
    try {
      const response = await fetch(`${this.getApiUrl()}/settings`);
      if (!response.ok) {
        this.setNote(`Backend settings unavailable: ${await readError(response)}`, true);
        return;
      }
      this.render(await response.json());
      this.fields.classList.remove("hidden");
      this.setNote("");
      this.testConnection(true);
    } catch {
      this.setNote("Backend not reachable. Check the Backend URL.", true);
    }
  }

  private render(data: SettingsResponse): void {
    const { settings, options, status } = data;
    this.loaded = settings;

    fillSelect(this.provider, options.llm_providers, settings.llm.provider);

    this.preset.innerHTML = '<option value="">Custom</option>';
    for (const p of options.llm_presets) {
      const opt = document.createElement("option");
      opt.value = p.base_url;
      opt.textContent = p.label;
      this.preset.appendChild(opt);
    }
    this.baseUrl.value = settings.llm.base_url;
    this.syncPreset();

    this.apiKey.value = "";
    this.apiKey.placeholder = settings.llm.api_key_set ? "Saved (type to replace)" : "Not needed for local servers";
    this.model.value = settings.llm.model;
    this.llmLanguage.value = settings.llm.language;
    this.userName.value = settings.llm.user_name;
    this.assistantName.value = settings.llm.assistant_name;

    fillSelect(this.sttModel, options.whisper_models, settings.stt.model);
    fillSelect(this.sttDevice, options.whisper_devices, settings.stt.device);
    this.sttLanguage.value = settings.stt.language;
    fillSelect(this.ttsVoice, options.piper_voices, settings.tts.voice);

    const down = Object.entries(status).filter(([, ok]) => !ok).map(([name]) => name.toUpperCase());
    if (down.length) this.setNote(`Not running: ${down.join(", ")}`, true);
  }

  /** Ask the backend to contact the LLM server in the form and list its models. */
  async testConnection(silent = false): Promise<void> {
    this.testBtn.disabled = true;
    if (!silent) this.setNote("Contacting the LLM server...");
    try {
      const body: Record<string, string> = {
        provider: this.provider.value,
        base_url: this.baseUrl.value.trim(),
      };
      if (this.apiKey.value) body.api_key = this.apiKey.value;
      const response = await fetch(`${this.getApiUrl()}/settings/llm/models`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const data = await response.json();
      this.modelList.innerHTML = "";
      for (const name of data.models || []) {
        const opt = document.createElement("option");
        opt.value = name;
        this.modelList.appendChild(opt);
      }
      if (data.available) {
        const count = (data.models || []).length;
        if (!silent) this.setNote(`Connected: ${count} model${count === 1 ? "" : "s"} available.`);
        if (count === 1 && !this.model.value) this.model.value = data.models[0];
      } else {
        this.setNote(`LLM server: ${data.error || "not reachable"}`, true);
      }
    } catch {
      this.setNote("Backend not reachable.", true);
    } finally {
      this.testBtn.disabled = false;
    }
  }

  private buildPatch(): Record<string, Record<string, unknown>> {
    if (!this.loaded) return {};
    const current = this.loaded;
    const patch: Record<string, Record<string, unknown>> = {};
    const set = (section: string, key: string, value: unknown, old: unknown) => {
      if (value !== old) (patch[section] ||= {})[key] = value;
    };

    set("llm", "provider", this.provider.value, current.llm.provider);
    set("llm", "base_url", this.baseUrl.value.trim().replace(/\/+$/, ""), current.llm.base_url);
    set("llm", "model", this.model.value.trim(), current.llm.model);
    set("llm", "language", this.llmLanguage.value.trim(), current.llm.language);
    set("llm", "user_name", this.userName.value.trim(), current.llm.user_name);
    set("llm", "assistant_name", this.assistantName.value.trim(), current.llm.assistant_name);
    if (this.apiKey.value) (patch.llm ||= {}).api_key = this.apiKey.value;

    set("stt", "model", this.sttModel.value, current.stt.model);
    set("stt", "device", this.sttDevice.value, current.stt.device);
    set("stt", "language", this.sttLanguage.value.trim(), current.stt.language);
    set("tts", "voice", this.ttsVoice.value, current.tts.voice);
    return patch;
  }

  /** Send only the changed fields. Reloading Whisper can take a while. */
  async save(): Promise<SaveResult> {
    const patch = this.buildPatch();
    if (!Object.keys(patch).length) return { ok: true };

    const slow = patch.stt && ("model" in patch.stt || "device" in patch.stt);
    this.setNote(slow ? "Saving... loading the new Whisper model, please wait." : "Saving...");
    try {
      const response = await fetch(`${this.getApiUrl()}/settings`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(patch),
      });
      if (!response.ok) {
        const message = await readError(response);
        this.setNote(message, true);
        return { ok: false, message };
      }
      const data: SettingsResponse = await response.json();
      this.render(data);
      this.setNote(data.reloaded?.length ? `Applied: ${data.reloaded.join(", ").toUpperCase()}` : "Saved.");
      return { ok: true };
    } catch {
      const message = "Backend not reachable.";
      this.setNote(message, true);
      return { ok: false, message };
    }
  }

  get isOpen(): boolean {
    return (this.section as HTMLDetailsElement).open;
  }
}
