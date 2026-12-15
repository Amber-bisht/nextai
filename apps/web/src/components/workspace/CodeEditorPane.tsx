"use client";

import { memo, useEffect, useMemo, useState } from "react";
import { Check, ChevronRight, Code2, Copy } from "lucide-react";
import { codeToHtml } from "shiki";
import { ScrollArea, ScrollBar } from "@/components/ui/scroll-area";
import { detectCodeLanguage, FileTypeIcon } from "@/components/workspace/FileTypeIcon";

export const CodeEditorPane = memo(function CodeEditorPane({
  filePath,
  content,
}: {
  filePath: string | null;
  content: string;
}) {
  const [highlightedHtml, setHighlightedHtml] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  const langMeta = useMemo(
    () => (filePath ? detectCodeLanguage(filePath) : { lang: "text", label: "Plain Text" }),
    [filePath],
  );

  const lines = useMemo(() => (content ? content.split("\n") : []), [content]);

  useEffect(() => {
    let cancelled = false;
    setCopied(false);

    if (!filePath || !content) {
      setHighlightedHtml(null);
      return;
    }

    // Highlight asynchronously with VS Code's Dark+ theme; cancel stale renders on rapid file clicks.
    void (async () => {
      try {
        const html = await codeToHtml(content, {
          lang: langMeta.lang,
          theme: "dark-plus",
        });
        if (!cancelled) setHighlightedHtml(html);
      } catch {
        if (!cancelled) setHighlightedHtml(null);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [filePath, content, langMeta.lang]);

  async function handleCopy() {
    if (!content) return;
    try {
      await navigator.clipboard.writeText(content);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      // Clipboard may be unavailable in restricted contexts.
    }
  }

  if (!filePath) {
    return (
      <div className="flex-1 h-full min-h-0 flex flex-col items-center justify-center bg-[#1E1E1E] text-center p-8 space-y-2.5 select-none">
        <Code2 className="w-10 h-10 text-[#3C3C3C]" />
        <p className="text-xs font-medium text-[#CCCCCC]">
          Select a file from Explorer to inspect generated code
        </p>
        <p className="text-[11px] text-[#858585]">
          Browse folders on the left or type in the filter box to jump to a file.
        </p>
      </div>
    );
  }

  const segments = filePath.split("/").filter(Boolean);
  const fileName = segments[segments.length - 1] ?? filePath;

  return (
    <div className="flex flex-col flex-1 h-full min-h-0 bg-[#1E1E1E] overflow-hidden">
      {/* VS Code Editor Tab Strip */}
      <div className="shrink-0 h-9 bg-[#252526] border-b border-[#181818] flex items-center justify-between pr-2">
        <div className="h-full flex items-center min-w-0">
          <div className="h-full px-3 bg-[#1E1E1E] border-t-2 border-t-[#FFC900] border-r border-r-[#252526] flex items-center gap-2 text-xs text-[#FFFFFF] min-w-0">
            <FileTypeIcon path={filePath} className="w-3.5 h-3.5 shrink-0" />
            <span className="truncate font-mono text-[12px]">{fileName}</span>
          </div>
        </div>

        <button
          type="button"
          onClick={() => void handleCopy()}
          disabled={!content}
          className="inline-flex items-center gap-1.5 px-2 py-1 rounded text-[11px] text-[#CCCCCC] hover:text-white hover:bg-[#37373D] disabled:opacity-40 transition-colors"
        >
          {copied ? (
            <>
              <Check className="w-3 h-3 text-emerald-400" />
              <span className="text-emerald-400">Copied</span>
            </>
          ) : (
            <>
              <Copy className="w-3 h-3" />
              <span>Copy</span>
            </>
          )}
        </button>
      </div>

      {/* VS Code Breadcrumb Path */}
      <div className="shrink-0 px-3 py-1 bg-[#1E1E1E] border-b border-[#252526] flex items-center gap-1 text-[11px] text-[#858585] font-mono overflow-x-auto no-scrollbar">
        {segments.map((seg, idx) => {
          const isLast = idx === segments.length - 1;
          return (
            <span key={`${seg}-${idx}`} className="inline-flex items-center gap-1 shrink-0">
              {idx > 0 && <ChevronRight className="w-3 h-3 text-[#6E7681]" />}
              {isLast && <FileTypeIcon path={filePath} className="w-3 h-3 shrink-0" />}
              <span className={isLast ? "text-[#CCCCCC]" : "text-[#858585]"}>{seg}</span>
            </span>
          );
        })}
      </div>

      {/* Code Area with Line-Number Gutter + Shiki Dark+ Highlighting */}
      <ScrollArea className="flex-1 min-h-0 overflow-hidden bg-[#1E1E1E]">
        <div className="flex min-w-full font-mono text-[12px] leading-[20px]">
          <div
            aria-hidden="true"
            className="shrink-0 py-3 pl-3 pr-3 text-right select-none text-[#6E7681] bg-[#1E1E1E] border-r border-[#252526] tabular-nums sticky left-0 z-10"
          >
            {(lines.length > 0 ? lines : [""]).map((_, i) => (
              <div key={i} className="h-[20px] leading-[20px]">
                {i + 1}
              </div>
            ))}
          </div>

          <div className="flex-1 min-w-0">
            {highlightedHtml ? (
              <div
                className="[&>pre]:!bg-transparent [&>pre]:m-0 [&>pre]:py-3 [&>pre]:px-4 [&>pre]:text-[12px] [&>pre]:leading-[20px] [&>pre]:font-mono [&>pre_code]:leading-[20px] [&_.line]:inline-block [&_.line]:min-h-[20px]"
                dangerouslySetInnerHTML={{ __html: highlightedHtml }}
              />
            ) : (
              <pre className="py-3 px-4 text-[#D4D4D4] whitespace-pre leading-[20px]">
                <code>{content || "// Empty file"}</code>
              </pre>
            )}
          </div>
        </div>
        <ScrollBar orientation="horizontal" />
      </ScrollArea>

      {/* VS Code Bottom Status Bar */}
      <div className="shrink-0 h-6 px-3 bg-[#181818] border-t border-[#252526] flex items-center justify-between gap-3 text-[11px] font-mono text-[#858585]">
        <span className="truncate">{filePath}</span>
        <div className="flex items-center gap-3 shrink-0 tabular-nums">
          <span>{lines.length} lines</span>
          <span>UTF-8</span>
          <span className="text-[#CCCCCC]">{langMeta.label}</span>
        </div>
      </div>
    </div>
  );
});
