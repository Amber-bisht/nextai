"use client";

import { memo } from "react";
import {
  Database,
  FileCode2,
  FileText,
  Image as ImageIcon,
  KeyRound,
  Settings2,
  Terminal,
} from "lucide-react";

export interface CodeLanguageMeta {
  lang: string;
  label: string;
}

const EXTENSION_LANGUAGE_MAP: Record<string, CodeLanguageMeta> = {
  tsx: { lang: "tsx", label: "TypeScript JSX" },
  ts: { lang: "typescript", label: "TypeScript" },
  mts: { lang: "typescript", label: "TypeScript" },
  cts: { lang: "typescript", label: "TypeScript" },
  jsx: { lang: "jsx", label: "JavaScript JSX" },
  js: { lang: "javascript", label: "JavaScript" },
  mjs: { lang: "javascript", label: "JavaScript" },
  cjs: { lang: "javascript", label: "JavaScript" },
  css: { lang: "css", label: "CSS" },
  scss: { lang: "scss", label: "SCSS" },
  json: { lang: "json", label: "JSON" },
  jsonc: { lang: "json", label: "JSON with Comments" },
  prisma: { lang: "prisma", label: "Prisma" },
  sql: { lang: "sql", label: "SQL" },
  md: { lang: "markdown", label: "Markdown" },
  mdx: { lang: "mdx", label: "MDX" },
  html: { lang: "html", label: "HTML" },
  svg: { lang: "html", label: "SVG" },
  yml: { lang: "yaml", label: "YAML" },
  yaml: { lang: "yaml", label: "YAML" },
  toml: { lang: "toml", label: "TOML" },
  sh: { lang: "bash", label: "Shell Script" },
  bash: { lang: "bash", label: "Shell Script" },
  env: { lang: "dotenv", label: "Environment" },
};

export function detectCodeLanguage(filePath: string): CodeLanguageMeta {
  const base = filePath.split("/").pop()?.toLowerCase() ?? "";
  if (base === ".env" || base.startsWith(".env.")) {
    return { lang: "dotenv", label: "Environment" };
  }
  const dot = base.lastIndexOf(".");
  const ext = dot >= 0 ? base.slice(dot + 1) : "";
  return EXTENSION_LANGUAGE_MAP[ext] ?? { lang: "text", label: "Plain Text" };
}

function ReactAtomIcon({ className, color }: { className?: string; color: string }) {
  return (
    <svg viewBox="0 0 24 24" fill="none" className={className} aria-hidden="true">
      <circle cx="12" cy="12" r="2.1" fill={color} />
      <ellipse cx="12" cy="12" rx="9.5" ry="3.8" stroke={color} strokeWidth="1.5" />
      <ellipse
        cx="12"
        cy="12"
        rx="9.5"
        ry="3.8"
        stroke={color}
        strokeWidth="1.5"
        transform="rotate(60 12 12)"
      />
      <ellipse
        cx="12"
        cy="12"
        rx="9.5"
        ry="3.8"
        stroke={color}
        strokeWidth="1.5"
        transform="rotate(120 12 12)"
      />
    </svg>
  );
}

function TsxBadgeIcon({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" fill="none" className={className} aria-hidden="true">
      <rect x="1.5" y="2.5" width="21" height="19" rx="4" fill="#1E3A5F" stroke="#38BDF8" strokeWidth="1.2" />
      <text
        x="12"
        y="15.2"
        textAnchor="middle"
        fill="#38BDF8"
        fontSize="9.2"
        fontWeight="800"
        fontFamily="ui-monospace, SFMono-Regular, Menlo, monospace"
        letterSpacing="-0.4"
      >
        TSX
      </text>
    </svg>
  );
}

function PrismaGlyphIcon({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" fill="none" className={className} aria-hidden="true">
      <path
        d="M12.6 2.8a1 1 0 0 0-1.74-.04L3.8 14.96a1 1 0 0 0 .14 1.18l4.48 4.94a1 1 0 0 0 1.03.28l10.52-3.28a1 1 0 0 0 .6-1.4L12.6 2.8Zm-.38 3.63 5.26 9.8-6.87 2.14 1.61-11.94Z"
        fill="#2DD4BF"
      />
    </svg>
  );
}

function MicroBadgeIcon({
  text,
  bg,
  fg,
  className = "w-4 h-4",
}: {
  text: string;
  bg: string;
  fg: string;
  className?: string;
}) {
  return (
    <span
      aria-hidden="true"
      className={`inline-flex items-center justify-center rounded-[3px] font-mono font-bold leading-none select-none shrink-0 ${className}`}
      style={{ backgroundColor: bg, color: fg, fontSize: text.length > 2 ? "7px" : "8.5px" }}
    >
      {text}
    </span>
  );
}

export const FileTypeIcon = memo(function FileTypeIcon({
  path,
  className = "w-4 h-4 shrink-0",
}: {
  path: string;
  className?: string;
}) {
  const base = path.split("/").pop()?.toLowerCase() ?? "";
  const dot = base.lastIndexOf(".");
  const ext = dot >= 0 ? base.slice(dot + 1) : "";

  if (base === ".env" || base.startsWith(".env.")) {
    return <KeyRound className={`${className} text-emerald-400`} aria-hidden="true" />;
  }
  if (
    base === "next.config.ts" ||
    base === "next.config.mjs" ||
    base === "next.config.js" ||
    base === "postcss.config.mjs" ||
    base === "tailwind.config.ts" ||
    base === "tsconfig.json" ||
    base === "eslint.config.mjs"
  ) {
    return <Settings2 className={`${className} text-sky-400`} aria-hidden="true" />;
  }
  if (base === "package.json" || base === "package-lock.json") {
    return <MicroBadgeIcon text="{}" bg="#422006" fg="#FBBF24" className={className} />;
  }

  switch (ext) {
    case "tsx":
      return <TsxBadgeIcon className={className} />;
    case "jsx":
      return <ReactAtomIcon className={className} color="#F7DF1E" />;
    case "ts":
    case "mts":
    case "cts":
      return <MicroBadgeIcon text="TS" bg="#1E3A5F" fg="#60A5FA" className={className} />;
    case "js":
    case "mjs":
    case "cjs":
      return <MicroBadgeIcon text="JS" bg="#42390D" fg="#FACC15" className={className} />;
    case "css":
    case "scss":
    case "sass":
      return <MicroBadgeIcon text="#" bg="#0C4A6E" fg="#38BDF8" className={className} />;
    case "json":
    case "jsonc":
      return <MicroBadgeIcon text="{}" bg="#422006" fg="#FBBF24" className={className} />;
    case "prisma":
      return <PrismaGlyphIcon className={className} />;
    case "sql":
      return <Database className={`${className} text-indigo-400`} aria-hidden="true" />;
    case "md":
    case "mdx":
      return <MicroBadgeIcon text="MD" bg="#1E293B" fg="#CBD5E1" className={className} />;
    case "svg":
    case "png":
    case "jpg":
    case "jpeg":
    case "webp":
    case "gif":
    case "ico":
      return <ImageIcon className={`${className} text-purple-400`} aria-hidden="true" />;
    case "sh":
    case "bash":
      return <Terminal className={`${className} text-emerald-400`} aria-hidden="true" />;
    case "html":
      return <FileCode2 className={`${className} text-orange-400`} aria-hidden="true" />;
    case "yml":
    case "yaml":
    case "toml":
      return <FileCode2 className={`${className} text-pink-400`} aria-hidden="true" />;
    default:
      return <FileText className={`${className} text-neutral-400`} aria-hidden="true" />;
  }
});
