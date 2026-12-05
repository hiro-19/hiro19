import { Suspense } from "react";
import { AndroidLegacyRedirect } from "@/components/android/android-legacy-redirect";

export default function AndroidSettingsPage() {
  return (
    <div className="min-w-0 flex-1 p-4 lg:p-7">
      <Suspense fallback={null}>
        <AndroidLegacyRedirect view="settings" />
      </Suspense>
    </div>
  );
}
