import type { CSSProperties } from "react";

interface BrandLogoMarkProps {
  size?: number;
  className?: string;
}

export function BrandLogoMark({ size = 28, className = "" }: BrandLogoMarkProps) {
  const style: CSSProperties = { width: size, height: size };
  return (
    <img
      src="/logo-icon.png"
      alt="nextai"
      width={size}
      height={size}
      style={style}
      className={`shrink-0 select-none object-contain ${className}`}
    />
  );
}

interface BrandLogoProps {
  size?: "sm" | "md";
  className?: string;
}

export function BrandLogo({ size = "sm", className = "" }: BrandLogoProps) {
  const iconSize = size === "md" ? 32 : 28;
  const textClass = size === "md" ? "text-lg" : "text-base";
  return (
    <span className={`inline-flex items-center gap-2.5 select-none ${className}`}>
      <BrandLogoMark size={iconSize} />
      <span className={`font-bold tracking-tight ${textClass} leading-none`}>
        <span className="text-[#F5F3EF]">next</span>
        <span className="bg-gradient-to-b from-[#FFE000] to-[#FF8A00] bg-clip-text text-transparent">
          ai
        </span>
      </span>
    </span>
  );
}
