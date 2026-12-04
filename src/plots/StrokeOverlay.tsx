import { useId } from "react";

/** A brush or lasso stroke in progress, drawn over a cluster plot. An inverted stroke
 * (right button) shades its plot instead, with the stroke cut out, since it cuts the
 * spikes outside it. */
export function StrokeOverlay({
  points,
  tool,
  invert,
  bounds,
}: {
  points: number[][];
  tool: string;
  invert: boolean;
  /** The plot an inverted stroke shades (CSS px); the whole overlay if omitted. */
  bounds?: { x: number; y: number; width: number; height: number };
}) {
  const mask = useId();
  const brush = tool === "brush";
  const line = points.map((p) => p.join(",")).join(" ");
  const area = bounds ?? { x: 0, y: 0, width: "100%", height: "100%" };
  const shape = {
    points: line,
    fillRule: "evenodd" as const,
    strokeWidth: brush ? 18 : 1.5,
    strokeLinecap: "round" as const,
    strokeLinejoin: "round" as const,
  };
  return (
    <svg className="lasso-overlay" data-inverted={invert || undefined}>
      {invert ? (
        <>
          <defs>
            <mask id={mask}>
              <rect {...area} fill="white" />
              <polyline
                {...shape}
                fill={brush ? "none" : "black"}
                stroke={brush ? "black" : "none"}
              />
            </mask>
          </defs>
          <rect
            {...area}
            fill={brush ? "rgba(140,230,204,.3)" : "rgba(103,217,188,.12)"}
            mask={`url(#${mask})`}
          />
          {!brush && <polyline {...shape} fill="none" stroke="#8ce6cc" />}
        </>
      ) : (
        <polyline
          {...shape}
          fill={brush ? "none" : "rgba(103,217,188,.12)"}
          stroke="#8ce6cc"
          strokeOpacity={brush ? 0.3 : 1}
        />
      )}
    </svg>
  );
}
