"use client";

import { tr } from "@/lib/i18n/core";
import { useUILanguage } from "@/lib/i18n/provider";
import { cn } from "@/lib/utils"
import { Loader2Icon } from "lucide-react"

function Spinner({ className, ...props }: React.ComponentProps<"svg">) {
  "use no memo"; // Locale lookups depend on the active external language store.

  useUILanguage();
  return (
    <Loader2Icon data-slot="spinner" role="status" aria-label={tr("Loading")} className={cn("size-4 animate-spin", className)} {...props} />
  )
}

export { Spinner }
