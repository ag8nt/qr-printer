"use client";

import { AnimatePresence, motion } from "motion/react";
import {
  type KeyboardEvent,
  type PointerEvent,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";

export interface QuantityRulerProps {
  value: number;
  min?: number;
  max?: number;
  onChange: (nextValue: number) => void;
  ariaLabel?: string;
}

const TICK_SPACING = 18; // px between integer ticks
const INFLUENCE_RADIUS = 168; // px radius for height/opacity dome around needle
const TICK_MAX_HEIGHT = 38; // px height at exact needle center
const TICK_MIN_HEIGHT = 10; // px height at outer edges

function RollingDigit({
  digit,
  direction,
}: {
  digit: string;
  direction: number;
}) {
  return (
    <span className="relative inline-flex h-[1.25em] w-[0.68em] items-center justify-center overflow-hidden">
      <AnimatePresence mode="popLayout" initial={false} custom={direction}>
        <motion.span
          key={digit}
          custom={direction}
          variants={{
            enter: (dir: number) => ({
              y: dir >= 0 ? "75%" : "-75%",
              opacity: 0,
              filter: "blur(1.5px)",
            }),
            center: {
              y: "0%",
              opacity: 1,
              filter: "blur(0px)",
            },
            exit: (dir: number) => ({
              y: dir >= 0 ? "-75%" : "75%",
              opacity: 0,
              filter: "blur(1.5px)",
            }),
          }}
          initial="enter"
          animate="center"
          exit="exit"
          transition={{ duration: 0.16, ease: [0.22, 1, 0.36, 1] }}
          className="absolute inset-0 flex items-center justify-center"
        >
          {digit}
        </motion.span>
      </AnimatePresence>
    </span>
  );
}

export default function QuantityRuler({
  value,
  min = 1,
  max = 25,
  onChange,
  ariaLabel = "Number of copies",
}: QuantityRulerProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const trackRef = useRef<HTMLDivElement>(null);
  const tickRefs = useRef<(HTMLButtonElement | null)[]>([]);

  // Track visual continuous position (in value units, e.g. 1..max) without re-rendering during drag
  const posRef = useRef<number>(value);
  const targetRef = useRef<number>(value);
  const draggingRef = useRef<boolean>(false);
  const dragStartRef = useRef<{ x: number; startPos: number; moved: boolean }>({
    x: 0,
    startPos: value,
    moved: false,
  });
  const animFrameRef = useRef<number>(0);

  // Direction state for independent odometer digit animation
  const [hist, setHist] = useState<{ cur: number; dir: number }>({
    cur: value,
    dir: 1,
  });
  if (hist.cur !== value) {
    setHist({
      cur: value,
      dir: value >= hist.cur ? 1 : -1,
    });
  }

  const clampFloat = useCallback(
    (v: number) => Math.min(max, Math.max(min, v)),
    [min, max],
  );

  const clampInt = useCallback(
    (v: number) => Math.min(max, Math.max(min, Math.round(v))),
    [min, max],
  );

  const paintTicks = useCallback(
    (visualPos: number) => {
      const track = trackRef.current;
      if (track) {
        const offsetPx = -(visualPos - min) * TICK_SPACING;
        track.style.transform = `translate3d(${offsetPx}px, 0, 0)`;
      }

      const count = max - min + 1;
      for (let i = 0; i < count; i++) {
        const el = tickRefs.current[i];
        if (!el) continue;
        const distPx = Math.abs((min + i - visualPos) * TICK_SPACING);
        const norm = Math.min(1, distPx / INFLUENCE_RADIUS);
        const curve = 1 - norm;
        const scaleY =
          (TICK_MIN_HEIGHT + (TICK_MAX_HEIGHT - TICK_MIN_HEIGHT) * curve) /
          TICK_MAX_HEIGHT;
        const opacity = Math.max(0.08, 0.92 * (1 - Math.pow(norm, 1.35)));
        const bar = el.firstElementChild as HTMLElement | null;
        if (bar) {
          bar.style.transform = `scaleY(${scaleY.toFixed(3)})`;
          bar.style.opacity = opacity.toFixed(3);
        }
      }
    },
    [min, max],
  );

  const startGlide = useCallback(() => {
    if (animFrameRef.current) {
      window.cancelAnimationFrame(animFrameRef.current);
      animFrameRef.current = 0;
    }

    const step = () => {
      if (draggingRef.current) {
        animFrameRef.current = 0;
        return;
      }
      const diff = targetRef.current - posRef.current;
      if (Math.abs(diff) < 0.004) {
        posRef.current = targetRef.current;
        paintTicks(posRef.current);
        animFrameRef.current = 0;
        return;
      }
      posRef.current += diff * 0.28;
      paintTicks(posRef.current);
      animFrameRef.current = window.requestAnimationFrame(step);
    };

    animFrameRef.current = window.requestAnimationFrame(step);
  }, [paintTicks]);

  useEffect(() => {
    targetRef.current = clampFloat(value);
    if (!draggingRef.current) {
      startGlide();
    }
  }, [value, clampFloat, startGlide]);

  useEffect(() => {
    paintTicks(posRef.current);
    return () => {
      if (animFrameRef.current) {
        window.cancelAnimationFrame(animFrameRef.current);
      }
    };
  }, [paintTicks]);

  const commitValue = useCallback(
    (nextInt: number) => {
      if (nextInt !== value) {
        if (typeof navigator !== "undefined" && "vibrate" in navigator) {
          try {
            navigator.vibrate(4);
          } catch {
            // Ignore unsupported vibration calls.
          }
        }
        onChange(nextInt);
      }
    },
    [value, onChange],
  );

  const handlePointerDown = (e: PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 && e.pointerType === "mouse") return;
    draggingRef.current = true;
    if (animFrameRef.current) {
      window.cancelAnimationFrame(animFrameRef.current);
      animFrameRef.current = 0;
    }
    dragStartRef.current = {
      x: e.clientX,
      startPos: posRef.current,
      moved: false,
    };
    e.currentTarget.setPointerCapture(e.pointerId);
  };

  const handlePointerMove = (e: PointerEvent<HTMLDivElement>) => {
    if (!draggingRef.current) return;
    const dx = e.clientX - dragStartRef.current.x;
    if (Math.abs(dx) > 4) {
      dragStartRef.current.moved = true;
    }
    const nextFloat = clampFloat(dragStartRef.current.startPos - dx / TICK_SPACING);
    posRef.current = nextFloat;
    paintTicks(nextFloat);

    const snapped = clampInt(nextFloat);
    if (snapped !== targetRef.current) {
      targetRef.current = snapped;
      commitValue(snapped);
    }
  };

  const handlePointerUp = (e: PointerEvent<HTMLDivElement>) => {
    if (!draggingRef.current) return;
    draggingRef.current = false;
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
    const snapped = clampInt(posRef.current);
    targetRef.current = snapped;
    commitValue(snapped);
    startGlide();
  };

  const handleKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key === "ArrowRight" || e.key === "ArrowUp") {
      e.preventDefault();
      commitValue(clampInt(value + 1));
    } else if (e.key === "ArrowLeft" || e.key === "ArrowDown") {
      e.preventDefault();
      commitValue(clampInt(value - 1));
    } else if (e.key === "Home") {
      e.preventDefault();
      commitValue(min);
    } else if (e.key === "End") {
      e.preventDefault();
      commitValue(max);
    }
  };

  const formatted = String(value).padStart(2, "0");
  const count = max - min + 1;

  return (
    <div
      ref={containerRef}
      role="slider"
      tabIndex={0}
      aria-label={ariaLabel}
      aria-valuemin={min}
      aria-valuemax={max}
      aria-valuenow={value}
      onKeyDown={handleKeyDown}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={handlePointerUp}
      onPointerCancel={handlePointerUp}
      className="relative h-[126px] w-full cursor-grab touch-none select-none overflow-hidden rounded-2xl active:cursor-grabbing focus-visible:outline-2 focus-visible:outline-zinc-900"
    >
      {/* Edge fade mask matching minimal studio aesthetic */}
      <div
        className="pointer-events-none absolute inset-0 z-0"
        style={{
          maskImage:
            "linear-gradient(90deg, transparent 0%, #000 14%, #000 86%, transparent 100%)",
          WebkitMaskImage:
            "linear-gradient(90deg, transparent 0%, #000 14%, #000 86%, transparent 100%)",
        }}
      >
        {/* Sliding grey tick ruler centered at 50% */}
        <div
          ref={trackRef}
          className="pointer-events-auto absolute top-[58px] left-1/2 flex h-10 items-center"
          style={{ willChange: "transform" }}
        >
          {Array.from({ length: count }, (_, i) => {
            const tickVal = min + i;
            return (
              <button
                key={tickVal}
                ref={(el) => {
                  tickRefs.current[i] = el;
                }}
                type="button"
                tabIndex={-1}
                aria-label={`${tickVal} ${tickVal === 1 ? "copy" : "copies"}`}
                onClick={() => {
                  if (!dragStartRef.current.moved) {
                    commitValue(tickVal);
                  }
                }}
                style={{
                  left: `${i * TICK_SPACING}px`,
                  width: `${TICK_SPACING}px`,
                }}
                className="absolute -translate-x-1/2 flex h-12 items-center justify-center bg-transparent p-0"
              >
                <span
                  aria-hidden="true"
                  style={{ height: `${TICK_MAX_HEIGHT}px` }}
                  className="block w-[3.5px] origin-center rounded-full bg-zinc-300"
                />
              </button>
            );
          })}
        </div>
      </div>

      {/* Fixed centered black lollipop pill + filleted needle (matches reference video) */}
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-x-0 top-1.5 z-10 flex flex-col items-center drop-shadow-[0_6px_14px_rgba(10,10,13,0.18)]"
      >
        {/* Seamless unified SVG silhouette for pill + curved neck + needle */}
        <div className="relative flex items-center justify-center">
          <svg
            width="72"
            height="108"
            viewBox="0 0 72 108"
            fill="none"
            xmlns="http://www.w3.org/2000/svg"
            className="block"
          >
            <path
              d="M21 2H51C60.9411 2 69 10.0589 69 20V22C69 31.9411 60.9411 40 51 40H43.5C39.8 40 38.2 41.8 38.2 46V104C38.2 105.215 37.215 106.2 36 106.2C34.785 106.2 33.8 105.215 33.8 104V46C33.8 41.8 32.2 40 28.5 40H21C11.0589 40 3 31.9411 3 22V20C3 10.0589 11.0589 2 21 2Z"
              fill="#0A0A0D"
            />
          </svg>
          <span className="num absolute top-[11px] flex items-center font-semibold text-[18px] tracking-tight text-white">
            <RollingDigit digit={formatted[0]} direction={hist.dir} />
            <RollingDigit digit={formatted[1]} direction={hist.dir} />
          </span>
        </div>
      </div>
    </div>
  );
}
