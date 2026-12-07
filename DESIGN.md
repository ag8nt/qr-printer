# Design System — KioskPrint

## Visual World

**Midnight** (`dark` / `grotesk-sans` / `cool`, committed posture): cold midnight-blue ground (`oklch(14% 0.048 264)`), stepped blue-slate surfaces (`--color-paper-2`, `--color-paper-3`), cool white ink (`--color-ink`), square-cut 0px geometry, and one azure signal (`--color-accent: oklch(80% 0.11 230)`).

## Tokens (`src/app/tokens.css`)

- **Surfaces:** `--color-paper` (`oklch(14% 0.048 264)`), `--color-paper-2` (`oklch(18.5% 0.052 264)`), `--color-paper-3` (`oklch(23% 0.055 264)`)
- **Ink & Rules:** `--color-ink` (`oklch(95% 0.016 250)`), `--color-ink-2` (`oklch(88% 0.05 245)`), `--color-muted` (`oklch(73% 0.04 256)`), `--color-rule` (`oklch(29% 0.058 264)`), `--color-rule-2` (`oklch(40% 0.06 262)`)
- **Signals:** `--color-accent` (`oklch(80% 0.11 230)`), `--color-accent-ink` (`oklch(16% 0.05 264)`), `--color-focus` (`oklch(84% 0.12 228)`), `--color-success` (`oklch(76% 0.13 150)`), `--color-error` (`oklch(72% 0.15 27)`)
- **Typography:** Single variable family `Mona Sans` (`wdth` + `wght` via `next/font/google`). Expanded 300 (`125%` stretch) for display titles and hero figures (`tabular-nums`); normal width 400/500 for body, labels, and tabular pricing rows.
- **Layout:** Phone-first `max-w-md` centered column (`360px–430px` primary target), `100dvh` shell with `env(safe-area-inset-bottom)` sticky thumb-zone bottom bar, `44px+` touch targets, `overflow-x: clip`.
- **Motion:** 180ms `transform`/`opacity` step transitions with exponential `--ease-out`, `scaleX` top progress meter, and `MotionConfig reducedMotion="user"` + CSS `prefers-reduced-motion` fallback.

## Installed Registry Components (`src/components/kokonutui/`)

- `dot-field.tsx` (MIT, adapted to transparent ground + `--color-muted` dots)
- `wheel-picker.tsx` (MIT, 3D copy selector paired with 44px `+/-` buttons)
- `slide-to-confirm.tsx` (MIT, adapted to Midnight square geometry + `--color-accent` for `DEMO_MODE` trigger)
- `ai-loading.tsx` (MIT, adapted to `transform`/`opacity` step reveal for live server/print progress)
- `receipt-printer.tsx` (MIT, adapted to INR `₹` formatting and `DONE` tear-off receipt)
