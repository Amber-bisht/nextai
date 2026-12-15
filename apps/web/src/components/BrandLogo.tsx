import { useId, type CSSProperties } from "react";

interface BrandLogoMarkProps {
  size?: number;
  className?: string;
}

/**
 * Pure-vector 6-node connected lattice mark (4x3 grid, 58px nodes, 61px step).
 * Uses explicit quadratic Bezier bridges so edges stay razor-sharp at any DPI.
 */
export function BrandLogoMark({ size = 28, className = "" }: BrandLogoMarkProps) {
  const uid = useId().replace(/:/g, "");
  const gradId = `nextai-gold-${uid}`;
  const clipId = `nextai-node-clip-${uid}`;
  const width = Math.round(size * (241 / 180));
  const style: CSSProperties = { width, height: size };

  return (
    <svg
      viewBox="0 0 241 180"
      width={width}
      height={size}
      style={style}
      fill="none"
      aria-hidden="true"
      className={`shrink-0 select-none drop-shadow-[0_2px_10px_rgba(255,188,1,0.18)] ${className}`}
    >
      <defs>
        <linearGradient id={gradId} x1="0" y1="0" x2="241" y2="180" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#FFD21A" />
          <stop offset="55%" stopColor="#FFBC01" />
          <stop offset="100%" stopColor="#FF9500" />
        </linearGradient>
        <clipPath id={clipId}>
          <polygon points="120,-4 220,-4 220,20 150,90 120,90" />
        </clipPath>
      </defs>

      {/* 5 connected amber nodes */}
      <g fill={`url(#${gradId})`}>
        <rect x="0" y="0" width="58" height="58" rx="12" />
        <rect x="0" y="122" width="58" height="58" rx="12" />
        <rect x="61" y="61" width="58" height="58" rx="12" />
        <rect x="122" y="122" width="58" height="58" rx="12" />
        <rect x="183" y="61" width="58" height="58" rx="12" />

        {/* (0,0) <-> (1,1) */}
        <path d="M 33 33 L 58 33 Q 58 61 86 61 L 86 86 L 61 86 Q 61 58 33 58 Z" />
        {/* (0,2) <-> (1,1) */}
        <path d="M 33 147 L 33 122 Q 61 122 61 94 L 86 94 L 86 119 Q 58 119 58 147 Z" />
        {/* (1,1) <-> (2,2) */}
        <path d="M 94 94 L 119 94 Q 119 122 147 122 L 147 147 L 122 147 Q 122 119 94 119 Z" />
        {/* (2,2) <-> (3,1) */}
        <path d="M 155 147 L 155 122 Q 183 122 183 94 L 208 94 L 208 119 Q 180 119 180 147 Z" />
      </g>

      {/* Contrast top-right node (2,0) with clean diagonal join toward (3,1) */}
      <g clipPath={`url(#${clipId})`} fill="#F5F3EF">
        <rect x="122" y="0" width="58" height="58" rx="12" />
        <path d="M 155 33 L 180 33 Q 180 61 208 61 L 208 86 L 183 86 Q 183 58 155 58 Z" />
      </g>
    </svg>
  );
}

interface BrandLogoProps {
  size?: "sm" | "md";
  className?: string;
}

export function BrandLogo({ size = "sm", className = "" }: BrandLogoProps) {
  const iconHeight = size === "md" ? 30 : 26;
  const textClass = size === "md" ? "text-[23px]" : "text-[20px]";
  return (
    <span
      aria-label="nextAi"
      className={`inline-flex items-center gap-2.5 select-none ${className}`}
    >
      <BrandLogoMark size={iconHeight} />
      <span
        aria-hidden="true"
        className={`inline-flex items-baseline font-semibold tracking-[-0.03em] ${textClass} leading-none text-[#F5F3EF]`}
      >
        <span>nextA</span>
        <svg
          viewBox="0 0 8 20"
          className="inline-block h-[0.74em] w-auto ml-[0.035em] overflow-visible"
          fill="none"
        >
          <circle cx="4" cy="2.1" r="2.05" fill="#FFBC01" />
          <rect x="2.4" y="6.3" width="3.2" height="13.7" rx="0.5" fill="#F5F3EF" />
        </svg>
      </span>
    </span>
  );
}

interface CreditsCoinIconProps {
  size?: number;
  className?: string;
}

export function CreditsCoinIcon({ size = 18, className = "" }: CreditsCoinIconProps) {
  const style: CSSProperties = { width: size, height: size };
  return (
    <img
      src="/credits-coin.png"
      alt=""
      aria-hidden="true"
      width={size}
      height={size}
      style={style}
      className={`shrink-0 select-none object-contain inline-block ${className}`}
    />
  );
}

export function SupabaseLogoIcon({ size = 18, className = "" }: CreditsCoinIconProps) {
  const style: CSSProperties = { width: size, height: size };
  return (
    <img
      src="/supabase-logo.png"
      alt="Supabase"
      width={size}
      height={size}
      style={style}
      className={`shrink-0 select-none object-contain inline-block ${className}`}
    />
  );
}
