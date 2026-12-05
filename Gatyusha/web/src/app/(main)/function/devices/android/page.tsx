import { Suspense } from "react";
import { AndroidLegacyRedirect } from "@/components/android/android-legacy-redirect";

export default function AndroidDevicesPage() {
  return (
    <Suspense fallback={null}><AndroidLegacyRedirect view="devices" /></Suspense>
  );
}
