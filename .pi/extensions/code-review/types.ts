/**
 * Types for the code review extension
 */

export interface FileChange {
  path: string;
  originalContent: string;
  modifiedContent: string;
  toolCallId: string;
  timestamp: number;
}

export interface DiffLine {
  type: "added" | "removed" | "context";
  content: string;
  oldLineNum?: number;
  newLineNum?: number;
}

export interface DiffHunk {
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  lines: DiffLine[];
}

export interface ReviewComment {
  id: string;
  filePath: string;
  lineNumber: number;
  text: string;
  createdAt: number;
}

export type ViewMode = "diff" | "full";
export type SourceMode = "agent" | "git";
