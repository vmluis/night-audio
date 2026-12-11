/** The confidence gauge: a 270° hairline dial, amber fill, 22 px. */
export function ConfidenceArc({ value }: { value: number }) {
  const clamped = Math.max(0, Math.min(1, Number.isFinite(value) ? value : 0));
  const radius = 8.4;
  const circumference = 2 * Math.PI * radius;
  const gauge = circumference * 0.75;

  return (
    <svg
      className="score-arc"
      viewBox="0 0 22 22"
      aria-hidden="true"
      focusable="false"
    >
      <circle
        className="score-arc__track"
        cx="11"
        cy="11"
        r={radius}
        fill="none"
        strokeWidth="1.25"
        strokeDasharray={`${gauge} ${circumference}`}
      />
      <circle
        className="score-arc__value"
        cx="11"
        cy="11"
        r={radius}
        fill="none"
        strokeWidth="1.25"
        strokeLinecap="round"
        strokeDasharray={`${gauge * clamped} ${circumference}`}
      />
    </svg>
  );
}
