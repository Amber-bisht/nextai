"use client";

import { memo, useMemo, useState } from "react";
import {
  ChevronDown,
  ChevronRight,
  ChevronsDownUp,
  ChevronsUpDown,
  Folder,
  FolderOpen,
  Search,
  X,
} from "lucide-react";
import { ScrollArea } from "@/components/ui/scroll-area";
import { FileTypeIcon } from "@/components/workspace/FileTypeIcon";

interface FolderNode {
  kind: "folder";
  name: string;
  path: string;
  children: TreeNode[];
}

interface FileNode {
  kind: "file";
  name: string;
  path: string;
}

type TreeNode = FolderNode | FileNode;

function buildFileTree(paths: string[]): TreeNode[] {
  const root: { children: Map<string, FolderNode | FileNode> } = { children: new Map() };

  for (const fullPath of paths) {
    const parts = fullPath.split("/").filter(Boolean);
    if (parts.length === 0) continue;

    let cursor = root;
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i]!;
      const currentPath = parts.slice(0, i + 1).join("/");
      const isLast = i === parts.length - 1;

      if (isLast) {
        cursor.children.set(`file:${part}`, {
          kind: "file",
          name: part,
          path: fullPath,
        });
      } else {
        const key = `dir:${part}`;
        let existing = cursor.children.get(key);
        if (!existing || existing.kind !== "folder") {
          existing = {
            kind: "folder",
            name: part,
            path: currentPath,
            children: [],
          };
          cursor.children.set(key, existing);
        }
        const subMap = (existing as FolderNode & { _map?: Map<string, TreeNode> })._map ?? new Map();
        (existing as FolderNode & { _map?: Map<string, TreeNode> })._map = subMap;
        cursor = { children: subMap };
      }
    }
  }

  function finalize(map: Map<string, TreeNode>): TreeNode[] {
    const folders: FolderNode[] = [];
    const files: FileNode[] = [];
    for (const node of map.values()) {
      if (node.kind === "folder") {
        const internal = node as FolderNode & { _map?: Map<string, TreeNode> };
        folders.push({
          kind: "folder",
          name: node.name,
          path: node.path,
          children: internal._map ? finalize(internal._map) : [],
        });
      } else {
        files.push(node);
      }
    }
    folders.sort((a, b) => a.name.localeCompare(b.name));
    files.sort((a, b) => a.name.localeCompare(b.name));
    return [...folders, ...files];
  }

  return finalize(root.children);
}

function collectFolderPaths(nodes: TreeNode[]): string[] {
  const out: string[] = [];
  for (const node of nodes) {
    if (node.kind === "folder") {
      out.push(node.path, ...collectFolderPaths(node.children));
    }
  }
  return out;
}

export const FileTreeView = memo(function FileTreeView({
  files,
  selectedFile,
  onSelectFile,
}: {
  files: string[];
  selectedFile: string | null;
  onSelectFile: (path: string) => void;
}) {
  const [query, setQuery] = useState("");
  const [collapsedDirs, setCollapsedDirs] = useState<Set<string>>(() => new Set());

  const filteredFiles = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return files;
    return files.filter((f) => f.toLowerCase().includes(q));
  }, [files, query]);

  const tree = useMemo(() => buildFileTree(filteredFiles), [filteredFiles]);
  const allFolders = useMemo(() => collectFolderPaths(tree), [tree]);
  const isFiltering = query.trim().length > 0;
  const anyCollapsed = collapsedDirs.size > 0;

  function toggleDir(path: string) {
    setCollapsedDirs((prev) => {
      const next = new Set(prev);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
  }

  function toggleAllDirs() {
    if (anyCollapsed) {
      setCollapsedDirs(new Set());
    } else {
      setCollapsedDirs(new Set(allFolders));
    }
  }

  function renderNodes(nodes: TreeNode[], depth: number) {
    return nodes.map((node) => {
      if (node.kind === "folder") {
        const expanded = isFiltering || !collapsedDirs.has(node.path);
        return (
          <div key={node.path}>
            <button
              type="button"
              onClick={() => toggleDir(node.path)}
              style={{ paddingLeft: `${depth * 12 + 8}px` }}
              className="w-full flex items-center gap-1.5 pr-2 py-1 text-left text-[12px] text-[#CCCCCC] hover:bg-[#2A2D2E] hover:text-white transition-colors select-none"
            >
              {expanded ? (
                <ChevronDown className="w-3.5 h-3.5 text-[#858585] shrink-0" />
              ) : (
                <ChevronRight className="w-3.5 h-3.5 text-[#858585] shrink-0" />
              )}
              {expanded ? (
                <FolderOpen className="w-4 h-4 text-[#90A4AE] shrink-0" />
              ) : (
                <Folder className="w-4 h-4 text-[#78909C] shrink-0" />
              )}
              <span className="truncate font-medium">{node.name}</span>
            </button>
            {expanded && (
              <div className="relative">
                <span
                  aria-hidden="true"
                  style={{ left: `${depth * 12 + 15}px` }}
                  className="absolute top-0 bottom-0 w-px bg-[#2B2B2B] pointer-events-none"
                />
                {renderNodes(node.children, depth + 1)}
              </div>
            )}
          </div>
        );
      }

      const isSelected = selectedFile === node.path;
      return (
        <button
          key={node.path}
          type="button"
          title={node.path}
          onClick={() => onSelectFile(node.path)}
          style={{ paddingLeft: `${depth * 12 + 22}px` }}
          className={`w-full flex items-center gap-1.5 pr-2.5 py-1 text-left text-[12px] transition-colors select-none ${
            isSelected
              ? "bg-[#37373D] text-white font-medium shadow-[inset_2px_0_0_#FFC900]"
              : "text-[#CCCCCC] hover:bg-[#2A2D2E] hover:text-white"
          }`}
        >
          <FileTypeIcon path={node.path} className="w-3.5 h-3.5 shrink-0" />
          <span className="truncate">{node.name}</span>
        </button>
      );
    });
  }

  return (
    <div className="flex flex-col h-full min-h-0 bg-[#181818] select-none">
      {/* VS Code Explorer Header */}
      <div className="shrink-0 h-9 px-3 border-b border-[#252526] flex items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 min-w-0">
          <span className="text-[11px] font-semibold tracking-wider uppercase text-[#BBBBBB]">
            Explorer
          </span>
          <span className="text-[10px] font-mono text-[#858585] tabular-nums">
            ({files.length})
          </span>
        </div>
        {allFolders.length > 0 && (
          <button
            type="button"
            onClick={toggleAllDirs}
            title={anyCollapsed ? "Expand All Folders" : "Collapse All Folders"}
            aria-label={anyCollapsed ? "Expand All Folders" : "Collapse All Folders"}
            className="p-1 rounded text-[#858585] hover:text-[#E5E5E5] hover:bg-[#2A2D2E] transition-colors"
          >
            {anyCollapsed ? (
              <ChevronsUpDown className="w-3.5 h-3.5" />
            ) : (
              <ChevronsDownUp className="w-3.5 h-3.5" />
            )}
          </button>
        )}
      </div>

      {/* Filter Box */}
      <div className="shrink-0 px-2 py-1.5 border-b border-[#252526]">
        <div className="relative flex items-center">
          <Search className="w-3 h-3 text-[#858585] absolute left-2 pointer-events-none" />
          <input
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Filter files..."
            aria-label="Filter files"
            className="w-full h-7 pl-6 pr-6 rounded bg-[#252526] border border-[#3C3C3C] text-[11px] text-[#CCCCCC] placeholder:text-[#858585] focus:outline-none focus:border-[#FFC900]/70"
          />
          {query && (
            <button
              type="button"
              onClick={() => setQuery("")}
              aria-label="Clear filter"
              className="absolute right-1.5 p-0.5 text-[#858585] hover:text-white"
            >
              <X className="w-3 h-3" />
            </button>
          )}
        </div>
      </div>

      {/* Tree Scroll Viewport */}
      <ScrollArea className="flex-1 min-h-0 overflow-hidden">
        <div className="py-1.5">
          {tree.length === 0 ? (
            <p className="px-3 py-6 text-center text-[11px] text-[#858585]">
              {files.length === 0 ? "No generated files yet." : "No matching files."}
            </p>
          ) : (
            renderNodes(tree, 0)
          )}
        </div>
      </ScrollArea>
    </div>
  );
});
