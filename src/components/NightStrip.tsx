import { useCallback, useEffect, useRef } from "react";
import type { EventType } from "../types/audio";
import { usePrefersReducedMotion } from "../app/useMediaQuery";

/**
 * The Night Strip.
 *
 * One band that holds the whole night: hour ticks, the live energy envelope,
 * amber notches where moments were caught, and a glowing scan edge. It is the
 * app's signature object and appears on Home (idle ruler), during analysis
 * (live) and on Results (tap to jump).
 *
 * Drawn on a canvas: a nine-hour scan at 8 values/second is ~260k samples, far
 * too many for a DOM node per value.
 */

const BONE = "233, 228, 216";
const AMBER = "242, 163, 60";

export interface StripEvent {
  id: string;
  startTime: number;
  endTime: number;
  type: EventType;
}

export type NightStripVariant = "hero" | "idle" | "compact";

interface NightStripProps {
  totalSec: number;
  /** Energy envelope, 0..1, growing as the scan advances. */
  strip?: number[];
  analyzedSec?: number;
  events?: StripEvent[];
  variant?: NightStripVariant;
  showHourLabels?: boolean;
  className?: string;
}

export function NightStrip({
  totalSec,
  strip,
  analyzedSec,
  events = [],
  variant = "compact",
  showHourLabels,
  className,
}: NightStripProps) {
  const wrapRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const reduced = usePrefersReducedMotion();

  const stateRef = useRef({
    totalSec,
    strip,
    analyzedSec,
    events,
    variant,
    labels: showHourLabels ?? variant !== "compact",
  });
  stateRef.current = {
    totalSec,
    strip,
    analyzedSec,
    events,
    variant,
    labels: showHourLabels ?? variant !== "compact",
  };

  const targetSec = variant === "idle" ? 0 : Math.max(0, analyzedSec ?? totalSec);
  const targetRef = useRef(targetSec);
  targetRef.current = targetSec;

  const displayedSec = useRef(0);
  const rafRef = useRef(0);

  const draw = useCallback(() => {
    const wrap = wrapRef.current;
    const canvas = canvasRef.current;
    if (!wrap || !canvas) return;

    const width = wrap.clientWidth;
    const height = wrap.clientHeight;
    if (width <= 0 || height <= 0) return;

    const dpr = Math.min(window.devicePixelRatio || 1, 3);
    const pixelWidth = Math.round(width * dpr);
    const pixelHeight = Math.round(height * dpr);
    if (canvas.width !== pixelWidth || canvas.height !== pixelHeight) {
      canvas.width = pixelWidth;
      canvas.height = pixelHeight;
    }
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, width, height);

    const state = stateRef.current;
    const total = Math.max(1, state.totalSec);
    const compact = state.variant === "compact";
    const idle = state.variant === "idle";
    const hero = state.variant === "hero";
    const padTop = compact ? 6 : 10;
    const padBottom = state.labels ? (compact ? 8 : 20) : compact ? 7 : 12;
    const bandHeight = Math.max(8, height - padTop - padBottom);
    const midY = padTop + bandHeight / 2;
    const half = bandHeight / 2;

    // Hour ticks across the whole night, labelled every 1–4 h.
    const hours = total / 3600;
    const labelStep = hours > 12 ? 4 : hours > 4 ? 3 : 1;
    const wholeHours = Math.floor(hours + 1e-6);
    for (let h = 0; h <= wholeHours; h += 1) {
      const x = Math.min(width - 1, (h * 3600 * width) / total) + 0.5;
      const major = h % labelStep === 0;
      ctx.fillStyle = `rgba(${BONE}, ${major ? 0.14 : 0.065})`;
      ctx.fillRect(x, padTop, 1, bandHeight);
    }

    // Baseline: the instrument is on even in silence.
    ctx.fillStyle = `rgba(${BONE}, ${idle ? 0.24 : 0.12})`;
    ctx.fillRect(0, Math.round(midY), width, 1);

    if (idle) {
      // A single amber tick marks the start of the night.
      ctx.fillStyle = `rgba(${AMBER}, 0.9)`;
      ctx.fillRect(3, Math.round(midY) - 5, 2, 11);
    }

    // Energy envelope: filled, mirrored, with a bright crest.
    const scan = idle ? 0 : Math.max(0, Math.min(total, displayedSec.current));
    const scanX = (scan / total) * width;
    const values = state.strip;

    if (scanX > 0 && values && values.length > 1) {
      const columns = Math.max(2, Math.ceil(scanX));
      const tops = new Float32Array(columns + 1);
      const bottoms = new Float32Array(columns + 1);
      for (let i = 0; i <= columns; i++) {
        const t = i / columns;
        const index = Math.min(
          values.length - 1,
          Math.max(0, Math.floor(t * (values.length - 1))),
        );
        const value = Math.max(0, Math.min(1, values[index] ?? 0));
        const amplitude = 1.1 + Math.pow(value, 0.82) * (half - 3);
        tops[i] = midY - amplitude;
        bottoms[i] = midY + amplitude;
      }

      const gradient = ctx.createLinearGradient(0, midY - half, 0, midY + half);
      gradient.addColorStop(0, "rgba(242, 163, 60, 0.015)");
      gradient.addColorStop(0.5, "rgba(242, 163, 60, 0.17)");
      gradient.addColorStop(1, "rgba(242, 163, 60, 0.015)");
      ctx.fillStyle = gradient;
      ctx.beginPath();
      ctx.moveTo(0, tops[0]);
      for (let i = 1; i <= columns; i++) ctx.lineTo(i, tops[i]);
      for (let i = columns; i >= 0; i--) ctx.lineTo(i, bottoms[i]);
      ctx.closePath();
      ctx.fill();

      ctx.lineWidth = 1;
      ctx.strokeStyle = "rgba(242, 163, 60, 0.85)";
      ctx.beginPath();
      ctx.moveTo(0, tops[0]);
      for (let i = 1; i <= columns; i++) ctx.lineTo(i, tops[i]);
      ctx.stroke();

      ctx.strokeStyle = "rgba(242, 163, 60, 0.32)";
      ctx.beginPath();
      ctx.moveTo(0, bottoms[0]);
      for (let i = 1; i <= columns; i++) ctx.lineTo(i, bottoms[i]);
      ctx.stroke();
    }

    // Soft glow under the scanned portion, plus the leading scan edge.
    // The wash is very faint and the edge glow fades both ways, so the strip
    // reads as lit from the inside rather than as a filled rectangle.
    if (!idle && scan > 0) {
      const wash = ctx.createLinearGradient(0, 0, 0, height);
      wash.addColorStop(0, "rgba(242, 163, 60, 0)");
      wash.addColorStop(0.5, "rgba(242, 163, 60, 0.035)");
      wash.addColorStop(1, "rgba(242, 163, 60, 0)");
      ctx.fillStyle = wash;
      ctx.fillRect(0, 0, scanX, height);

      if (scan < total * 0.999) {
        const radius = Math.max(48, height * 0.85);
        const edge = ctx.createLinearGradient(scanX - radius, 0, scanX + radius, 0);
        edge.addColorStop(0, "rgba(242, 163, 60, 0)");
        edge.addColorStop(0.5, "rgba(242, 163, 60, 0.13)");
        edge.addColorStop(1, "rgba(242, 163, 60, 0)");
        ctx.save();
        ctx.beginPath();
        ctx.rect(0, 0, width, height);
        ctx.clip();
        ctx.fillStyle = edge;
        ctx.fillRect(scanX - radius, 0, radius * 2, height);
        ctx.restore();

        ctx.fillStyle = "rgba(233, 228, 216, 0.5)";
        ctx.fillRect(
          Math.min(width - 1, Math.round(scanX)),
          padTop - 2,
          1,
          bandHeight + 4,
        );
      }
    }

    // Amber notches: the moments the gate kept.
    const notchY = height - padBottom + (compact ? 1 : 4);
    for (const event of state.events) {
      const x = Math.max(0, Math.min(width - 2, (event.startTime / total) * width));
      const span = Math.max(
        3,
        Math.min(width, ((event.endTime - event.startTime) / total) * width),
      );
      ctx.fillStyle = "rgba(242, 163, 60, 0.95)";
      ctx.fillRect(x, notchY, Math.min(span, width - x), compact ? 3 : 4);
      if (hero) {
        ctx.fillStyle = "rgba(242, 163, 60, 0.14)";
        ctx.fillRect(x, padTop, 1, bandHeight);
      }
    }

    // Hour labels live inside the band, at its foot.
    if (state.labels) {
      ctx.font = '9px "IBM Plex Mono", ui-monospace, monospace';
      ctx.fillStyle = "rgba(126, 133, 142, 0.95)";
      ctx.textBaseline = "alphabetic";
      for (let h = 0; h <= wholeHours; h += labelStep) {
        const x = (h * 3600 * width) / total;
        // Keep both end labels inside the band instead of clipping them.
        if (h === 0) {
          ctx.textAlign = "left";
          ctx.fillText(`${h}h`, 3, height - 5);
        } else if (h >= wholeHours) {
          ctx.textAlign = "right";
          ctx.fillText(`${h}h`, width - 3, height - 5);
        } else {
          ctx.textAlign = "center";
          ctx.fillText(`${h}h`, x, height - 5);
        }
      }
    }
  }, []);

  const tick = useCallback(() => {
    rafRef.current = 0;
    const target = targetRef.current;
    const difference = target - displayedSec.current;
    if (Math.abs(difference) <= Math.max(1, target * 0.0004)) {
      displayedSec.current = target;
      draw();
      return;
    }
    displayedSec.current += difference * 0.24;
    draw();
    rafRef.current = requestAnimationFrame(tick);
  }, [draw]);

  useEffect(() => {
    targetRef.current = targetSec;
    if (reduced) {
      displayedSec.current = targetSec;
      draw();
      return;
    }
    if (!rafRef.current) rafRef.current = requestAnimationFrame(tick);
    return () => {
      if (rafRef.current) {
        cancelAnimationFrame(rafRef.current);
        rafRef.current = 0;
      }
    };
  }, [targetSec, strip, events, variant, reduced, draw, tick]);

  useEffect(() => {
    const wrap = wrapRef.current;
    if (!wrap || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => draw());
    observer.observe(wrap);
    return () => observer.disconnect();
  }, [draw]);

  useEffect(() => {
    let alive = true;
    void document.fonts?.ready.then(() => {
      if (alive) draw();
    });
    return () => {
      alive = false;
    };
  }, [draw]);

  useEffect(
    () => () => {
      if (rafRef.current) cancelAnimationFrame(rafRef.current);
    },
    [],
  );

  return (
    <div
      ref={wrapRef}
      className={["strip", `strip--${variant}`, className].filter(Boolean).join(" ")}
    >
      <canvas ref={canvasRef} className="strip__canvas" aria-hidden="true" />
    </div>
  );
}
