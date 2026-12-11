interface SparklineProps {
  values?: number[];
}

/**
 * A 2 px polyline of the event energy envelope. No axes, no fill: it is a
 * fingerprint, not a chart.
 */
export function Sparkline({ values }: SparklineProps) {
  if (!values || values.length < 2) return null;

  const width = 58;
  const height = 16;
  const pad = 1;
  const points = values
    .map((raw, index) => {
      const value = Math.max(0, Math.min(1, Number.isFinite(raw) ? raw : 0));
      const x = (index / (values.length - 1)) * width;
      const y = height - pad - value * (height - pad * 2);
      return `${x.toFixed(2)},${y.toFixed(2)}`;
    })
    .join(" ");

  return (
    <svg
      className="spark"
      viewBox={`0 0 ${width} ${height}`}
      preserveAspectRatio="none"
      aria-hidden="true"
      focusable="false"
    >
      <polyline
        points={points}
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}
