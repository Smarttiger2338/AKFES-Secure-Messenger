import { useEffect } from "react";
import { isAndroidApp } from "./android-runtime";

/** Handle Android Back before the activity's default navigation. */
export function useAndroidBack(handleBack: () => boolean): void {
  useEffect(() => {
    if (!isAndroidApp) return;

    const onBack = (event: Event) => {
      if (handleBack()) event.preventDefault();
    };
    window.addEventListener("akfes:android-back", onBack);
    return () => window.removeEventListener("akfes:android-back", onBack);
  }, [handleBack]);
}
