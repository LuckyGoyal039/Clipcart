"use client";
import { ShieldCheck } from "lucide-react";
import { cn } from "@/components/ds/_internal/cn";
import { Checkbox } from "@/components/ds/checkbox/checkbox";
import { CONSENT_VERSION } from "@/lib/schemas";

/**
 * The face-use consent (legal text, versioned by CONSENT_VERSION): the new-character page and "One photo" on Create
 * show the same words. `testId` lands on the native checkbox (consent-checkbox is an e2e contract).
 */
export function ConsentCheckbox({
  checked,
  onChange,
  disabled,
  testId = "consent-checkbox",
  className,
}: {
  checked: boolean;
  onChange: (v: boolean) => void;
  disabled?: boolean;
  testId?: string;
  className?: string;
}) {
  return (
    <div
      className={cn(
        "rounded-control border border-line bg-bg-elev p-3 transition-colors duration-fast has-[:checked]:border-ok-border has-[:checked]:bg-ok-subtle",
        className,
      )}
    >
      <Checkbox
        testId={testId}
        checked={checked}
        onChange={(e) => onChange(e.target.checked)}
        disabled={disabled}
        label={
          <span className="flex items-center gap-1.5 font-medium">
            <ShieldCheck aria-hidden className="h-4 w-4 shrink-0 text-ok" /> I have permission to use this person&apos;s face
          </span>
        }
        description={
          <>
            These photos are of me, or of someone who agreed to have AI images made of them. I will not use ClipCart to impersonate,
            harass or deceive anyone. I can delete this character and all its photos and images at any time.
            <span className="mt-1 block font-mono">Consent version {CONSENT_VERSION}</span>
          </>
        }
      />
    </div>
  );
}
