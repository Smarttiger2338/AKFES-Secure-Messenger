import { invoke, isTauri } from "@tauri-apps/api/core";

export const isAndroidApp = import.meta.env.MODE === "android" && isTauri();
export const isAndroidLocalApp = isAndroidApp && import.meta.env.VITE_AKFES_ANDROID_LOCAL === "true";

export function saveAndroidDocument(fileName: string, mimeType: string, dataB64: string): Promise<boolean> {
  return invoke("save_android_document", { fileName, mimeType, dataB64 });
}
