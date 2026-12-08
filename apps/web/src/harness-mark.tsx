import { useId } from "react";

export function LiquidCloud() {
  const color = useId();
  return (
    <svg className="liquid-cloud-mark" viewBox="0 0 48 48" aria-hidden="true" focusable="false">
      <defs>
        <linearGradient id={color} x1="8%" y1="86%" x2="88%" y2="11%">
          <stop stopColor="#3627dc" />
          <stop offset=".46" stopColor="#547bf7" />
          <stop offset=".76" stopColor="#8467f0" />
          <stop offset="1" stopColor="#c4b5ff" />
        </linearGradient>
      </defs>
      <rect
        className="liquid-cloud-container"
        x="1"
        y="1"
        width="46"
        height="46"
        rx="11"
        fill="#f6f7fa"
      />
      <g className="liquid-cloud-emblem">
        <path
          fill={`url(#${color})`}
          d="M24 7.5c4.7 0 7.7 3.5 8.2 7.1 4.5.7 7.8 4.6 7.8 9.2 0 4.3-2.4 7.4-6 8.6-1.1 4.6-4.9 7.7-9.7 7.7-4.4 0-7.9-2.7-9.2-6.4-4.4-.8-7.4-4.4-7.4-9 0-4.3 2.7-7.8 6.7-9.1 1-4.6 4.7-8.1 9.6-8.1Z"
        />
        <path
          d="M12 22c1.2-3.1 3.8-4.3 6-4.8 1-4.1 3.8-6.2 7-6.2"
          fill="none"
          stroke="#ded9ff"
          strokeWidth="1.4"
          strokeLinecap="round"
          opacity=".64"
        />
      </g>
      <path
        className="liquid-cloud-terminal"
        d="m17 19 5 5-5 5m9 0h6"
        fill="none"
        stroke="#fff"
        strokeWidth="2.75"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

export function NeuralAurora() {
  const color = useId();
  return (
    <span className="neural-aurora-mark" aria-hidden="true">
      <span className="neural-halo" />
      <span className="neural-ripple" />
      <span className="neural-dots" />
      <svg className="neural-sparkle" viewBox="0 0 48 48" aria-hidden="true" focusable="false">
        <defs>
          <linearGradient id={color} x1="6%" y1="8%" x2="91%" y2="92%">
            <stop stopColor="#a8c7fa" />
            <stop offset=".42" stopColor="#6795ef" />
            <stop offset=".72" stopColor="#9e85ed" />
            <stop offset="1" stopColor="#e1d5ff" />
          </linearGradient>
        </defs>
        <path
          className="neural-sparkle-shape"
          fill={`url(#${color})`}
          d="M24 3C26 15 32 21 45 24C32 27 26 33 24 45C22 33 16 27 3 24C16 21 22 15 24 3Z"
        />
      </svg>
    </span>
  );
}
