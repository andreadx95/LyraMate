// Settings of this app (client side), shared by the avatar window and the
// settings window through localStorage; changes are announced with a Tauri event.

export const DEFAULT_API_URL = "http://localhost:8000";
export const SETTINGS_WINDOW_LABEL = "settings";
export const APP_SETTINGS_CHANGED = "app-settings-changed";

const KEYS = {
  apiUrl: "api_url",
  webcamDeviceId: "webcam_device_id",
  micDeviceId: "mic_device_id",
} as const;

export type AppSettings = {
  apiUrl: string;          // "" until the user saves it once
  webcamDeviceId?: string; // undefined = default device
  micDeviceId?: string;
};

export function loadAppSettings(): AppSettings {
  return {
    apiUrl: localStorage.getItem(KEYS.apiUrl) || "",
    webcamDeviceId: localStorage.getItem(KEYS.webcamDeviceId) || undefined,
    micDeviceId: localStorage.getItem(KEYS.micDeviceId) || undefined,
  };
}

function store(key: string, value?: string): void {
  if (value) localStorage.setItem(key, value);
  else localStorage.removeItem(key);
}

export function saveAppSettings(settings: AppSettings): void {
  store(KEYS.apiUrl, settings.apiUrl);
  store(KEYS.webcamDeviceId, settings.webcamDeviceId);
  store(KEYS.micDeviceId, settings.micDeviceId);
}

export function normalizeApiUrl(url: string): string {
  return url.trim().replace(/\/+$/, "");
}
