// Settings window: app settings (backend URL, webcam, microphone) and backend settings.
import { getVersion } from "@tauri-apps/api/app";
import { emit } from "@tauri-apps/api/event";
import { BackendSettingsPanel } from "./backendSettings.ts";
import {
  APP_SETTINGS_CHANGED,
  DEFAULT_API_URL,
  loadAppSettings,
  normalizeApiUrl,
  saveAppSettings,
  type AppSettings,
} from "./appSettings.ts";

const apiUrlInput = document.getElementById("api-url-input") as HTMLInputElement;
const webcamSelect = document.getElementById("webcam-select") as HTMLSelectElement;
const micSelect = document.getElementById("mic-select") as HTMLSelectElement;
const saveBtn = document.getElementById("settings-save-btn") as HTMLButtonElement;
const saveNote = document.getElementById("save-note") as HTMLElement;

let appSettings: AppSettings = loadAppSettings();
const backendSettings = new BackendSettingsPanel(() => appSettings.apiUrl || DEFAULT_API_URL);

function setSaveNote(text: string, isError = false): void {
  saveNote.textContent = text;
  saveNote.classList.toggle("settings-error", isError);
}

async function populateDevices(
  select: HTMLSelectElement,
  kind: MediaDeviceKind,
  fallbackLabel: string,
  current?: string
): Promise<void> {
  select.innerHTML = '<option value="">Default</option>';
  try {
    const devices = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === kind);
    for (const device of devices) {
      const opt = document.createElement("option");
      opt.value = device.deviceId;
      opt.textContent = device.label || `${fallbackLabel} ${select.options.length}`;
      select.appendChild(opt);
    }
  } catch (e) {
    console.error(`Failed to enumerate ${kind}:`, e);
  }
  select.value = current && Array.from(select.options).some((o) => o.value === current) ? current : "";
}

async function showAppVersion(): Promise<void> {
  try {
    (document.getElementById("app-version") as HTMLElement).textContent = `v${await getVersion()}`;
  } catch {
    // Not running inside Tauri (plain browser): no version to show.
  }
}

async function init(): Promise<void> {
  showAppVersion();
  apiUrlInput.value = appSettings.apiUrl || DEFAULT_API_URL;
  await Promise.all([
    populateDevices(webcamSelect, "videoinput", "Camera", appSettings.webcamDeviceId),
    populateDevices(micSelect, "audioinput", "Microphone", appSettings.micDeviceId),
  ]);
  if (!appSettings.apiUrl) {
    setSaveNote("Set the backend URL and press Save.");
  }
  await backendSettings.load();
}

async function save(): Promise<void> {
  const apiUrl = normalizeApiUrl(apiUrlInput.value);
  if (!apiUrl) {
    setSaveNote("The backend URL cannot be empty.", true);
    return;
  }
  const urlChanged = apiUrl !== appSettings.apiUrl;

  saveBtn.disabled = true;
  setSaveNote("Saving...");
  try {
    // Backend settings go to the backend they were loaded from, before switching URL.
    if (!urlChanged) {
      const result = await backendSettings.save();
      if (!result.ok) {
        setSaveNote("Backend settings not saved, see the message above.", true);
        return;
      }
    }

    appSettings = {
      apiUrl,
      webcamDeviceId: webcamSelect.value || undefined,
      micDeviceId: micSelect.value || undefined,
    };
    saveAppSettings(appSettings);
    await emit(APP_SETTINGS_CHANGED, appSettings);

    if (urlChanged) {
      // New backend: show its settings.
      await backendSettings.load();
      setSaveNote("Saved. Showing the settings of the new backend.");
    } else {
      setSaveNote("Saved.");
    }
  } finally {
    saveBtn.disabled = false;
  }
}

saveBtn.addEventListener("click", save);
apiUrlInput.addEventListener("keydown", (e) => {
  if (e.key === "Enter") save();
});

init();
