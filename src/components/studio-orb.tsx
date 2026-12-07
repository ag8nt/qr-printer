"use client";

import { cn } from "@/lib/utils";

export interface StudioOrbProps {
  size?: "sm" | "md" | "lg";
  active?: boolean;
  className?: string;
}

const SIZE_MAP = {
  sm: "size-6",
  md: "size-11",
  lg: "size-14",
} as const;

/**
 * Pure GPU-composited luminous plasma orb inspired by the ElevenLabs interactive voice sphere.
 * Uses layered pre-blurred radial/conic layers rotated via `transform` only (no canvas or blur shaders).
 */
export default function StudioOrb({
  size = "md",
  active = true,
  className,
}: StudioOrbProps) {
  return (
    <span
      aria-hidden="true"
      className={cn(
        "el-orb relative inline-flex shrink-0 items-center justify-center overflow-hidden rounded-full bg-[#06060b] shadow-[0_6px_18px_-4px_rgba(10,10,13,0.45),inset_0_0_0_1px_rgba(255,255,255,0.18)]",
        SIZE_MAP[size],
        active && "el-orb-active",
        className,
      )}
    >
      {/* Primary cyan-violet-magenta plasma crescent */}
      <span className="el-orb-layer-a pointer-events-none absolute -inset-[22%] rounded-full" />
      {/* Secondary warm pink-blue core flare */}
      <span className="el-orb-layer-b pointer-events-none absolute -inset-[18%] rounded-full" />
      {/* Deep center vignette + crisp inner rim */}
      <span
        className="pointer-events-none absolute inset-0 rounded-full"
        style={{
          background:
            "radial-gradient(circle at 58% 42%, rgba(6,6,11,0.78) 0%, rgba(6,6,11,0.35) 54%, rgba(255,255,255,0.22) 96%, rgba(255,255,255,0.48) 100%)",
        }}
      />
    </span>
  );
}
