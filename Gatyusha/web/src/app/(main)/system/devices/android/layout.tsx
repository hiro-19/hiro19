import { Suspense, type ReactNode } from "react";
import { AndroidNavigation } from "@/components/android/android-navigation";

export default function AndroidLayout({ children }: { children: ReactNode }) {
  return (
    <div className="mx-auto w-full min-w-0 max-w-[1440px]">
      <Suspense fallback={null}>
        <AndroidNavigation />
        {children}
      </Suspense>
    </div>
  );
}
