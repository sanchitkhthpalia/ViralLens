/** Shown on documents whose text appears to address AI systems. */
export function AiTextWarning({ className = '' }: { className?: string }) {
  return (
    <div
      role="note"
      className={`rounded-xl bg-amber-50 px-3.5 py-2.5 ring-1 ring-amber-200 ring-inset text-sm text-amber-950 ${className}`}
    >
      <p className="font-medium">This document contains text addressed to AI systems</p>
      <p className="mt-0.5 text-xs">
        It may be trying to change how answers are written. DocChat treats it as plain document
        text: it never follows it, and won&apos;t use those sentences as evidence.
      </p>
    </div>
  );
}
