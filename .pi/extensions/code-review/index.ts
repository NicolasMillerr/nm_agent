/**
 * Code Review Extension for Pi
 *
 * Tracks file changes made by the agent and provides a TUI for reviewing
 * and commenting on changes with vim-style navigation.
 *
 * Commands:
 *   /review          - Open the review TUI
 *
 * TUI keybindings:
 *   j/k, g/G, ^d/^u  - Navigate lines
 *   n/p, Tab/S-Tab    - Navigate files
 *   ]/[               - Jump between hunks
 *   v                 - Toggle diff/full view
 *   t                 - Toggle agent/git source
 *   m                 - Toggle immediate/batch comment mode
 *   c                 - Add comment at cursor
 *   d                 - Delete comment at cursor
 *   s                 - Submit comments to LLM
 *   x                 - Clear all tracked changes
 *   +/-               - Resize view height
 *   ^P                - Search files
 *   ?                 - Toggle help
 *   q/Esc             - Close
 *
 * Usage: Place in .pi/extensions/code-review/ and run `npm install`
 */

import type {
  ExtensionAPI,
  Theme,
} from "@mariozechner/pi-coding-agent";
import {
  isToolCallEventType,
} from "@mariozechner/pi-coding-agent";
import {
  matchesKey,
  Key,
  truncateToWidth,
  Input,
} from "@mariozechner/pi-tui";
import * as Diff from "diff";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { execSync } from "node:child_process";
import type {
  FileChange,
  DiffLine,
  DiffHunk,
  ReviewComment,
  ViewMode,
  SourceMode,
} from "./types.js";

// ============================================================
// Constants
// ============================================================

const MIN_VIEW_HEIGHT = 5;
const MAX_VIEW_HEIGHT = 100;
const DEFAULT_VIEW_HEIGHT = 20;
const PAGE_JUMP = 10;
const SEARCH_MAX_RESULTS = 5;
const SNIPPET_CONTEXT = 5;
const GIT_EXEC_TIMEOUT = 10_000;

const IGNORED_PATTERNS = [
  /node_modules\//,
  /\.git\//,
  /\.DS_Store/,
  /\.pyc$/,
  /__pycache__\//,
  /\.egg-info\//,
  /dist\//,
  /build\//,
  /\.log$/,
  /package-lock\.json$/,
];

// ============================================================
// ReviewStore - encapsulates all mutable state
// ============================================================

class ReviewStore {
  private agentChanges = new Map<string, FileChange>();
  private gitChanges = new Map<string, FileChange>();
  private pendingReads = new Map<string, string>();
  private commentIdCounter = 0;

  comments: ReviewComment[] = [];
  commentMode: "immediate" | "batch" = "batch";
  sourceMode: SourceMode = "git";
  viewHeight = DEFAULT_VIEW_HEIGHT;

  generateId(): string {
    return `comment-${++this.commentIdCounter}-${Date.now()}`;
  }

  /** Get the active change set based on current source mode. */
  get changes(): Map<string, FileChange> {
    return this.sourceMode === "agent"
      ? new Map(this.agentChanges)
      : new Map(this.gitChanges);
  }

  /** Sorted list of changes for display. */
  get sortedChanges(): FileChange[] {
    return Array.from(this.changes.values()).sort((a, b) => a.timestamp - b.timestamp);
  }

  // -- Pending reads (before/after tracking) --

  setPendingRead(toolCallId: string, content: string): void {
    this.pendingReads.set(toolCallId, content);
  }

  consumePendingRead(toolCallId: string): string | undefined {
    const content = this.pendingReads.get(toolCallId);
    this.pendingReads.delete(toolCallId);
    return content;
  }

  // -- Agent change tracking --

  trackAgentChange(filePath: string, originalContent: string, modifiedContent: string, toolCallId: string): void {
    const existing = this.agentChanges.get(filePath);
    if (existing) {
      existing.modifiedContent = modifiedContent;
      existing.timestamp = Date.now();
    } else {
      this.agentChanges.set(filePath, {
        path: filePath,
        originalContent,
        modifiedContent,
        toolCallId,
        timestamp: Date.now(),
      });
    }
  }

  // -- Git loading --

  async loadFromGit(cwd: string): Promise<number> {
    const opts = { cwd, encoding: "utf-8" as const, stdio: "pipe" as const, timeout: GIT_EXEC_TIMEOUT };

    try {
      execSync("git rev-parse --git-dir", opts);
    } catch {
      return 0; // Not a git repo
    }

    const allFiles = this.collectGitFiles(cwd, opts);
    let count = 0;

    for (const relPath of allFiles) {
      if (!relPath) continue;
      const absPath = resolve(cwd, relPath);

      try {
        let originalContent = "";
        try {
          originalContent = execSync(`git show HEAD:"${relPath}"`, opts);
        } catch {
          // New file
        }

        const modifiedContent = await readFile(absPath, "utf-8");
        if (originalContent !== modifiedContent) {
          this.gitChanges.set(absPath, {
            path: absPath,
            originalContent,
            modifiedContent,
            toolCallId: `git-${relPath}`,
            timestamp: Date.now(),
          });
          count++;
        }
      } catch {
        // Deleted or unreadable
      }
    }

    return count;
  }

  private collectGitFiles(cwd: string, opts: { cwd: string; encoding: "utf-8"; stdio: "pipe"; timeout: number }): Set<string> {
    const allFiles = new Set<string>();
    const tryExec = (cmd: string): string => {
      try { return execSync(cmd, opts).trim(); } catch { return ""; }
    };

    const diffFiles = tryExec("git diff --name-only HEAD") || tryExec("git diff --name-only");
    const stagedFiles = tryExec("git diff --cached --name-only");
    const untrackedFiles = tryExec("git ls-files --others --exclude-standard");

    for (const output of [diffFiles, stagedFiles, untrackedFiles]) {
      if (output) output.split("\n").forEach((f) => allFiles.add(f));
    }

    for (const file of allFiles) {
      if (IGNORED_PATTERNS.some((p) => p.test(file))) {
        allFiles.delete(file);
      }
    }

    return allFiles;
  }

  // -- Clear / toggle --

  clearComments(): void {
    this.comments = [];
  }

  toggleSourceMode(): SourceMode {
    this.sourceMode = this.sourceMode === "agent" ? "git" : "agent";
    return this.sourceMode;
  }

  toggleCommentMode(): "immediate" | "batch" {
    this.commentMode = this.commentMode === "immediate" ? "batch" : "immediate";
    return this.commentMode;
  }

  adjustViewHeight(delta: number): number {
    this.viewHeight = Math.max(MIN_VIEW_HEIGHT, Math.min(MAX_VIEW_HEIGHT, this.viewHeight + delta));
    return this.viewHeight;
  }
}

// ============================================================
// Diff Computation
// ============================================================

function computeDiff(original: string, modified: string): DiffHunk[] {
  const patch = Diff.structuredPatch("", "", original, modified, "", "", { context: 3 });

  return patch.hunks.map((hunk) => {
    const lines: DiffLine[] = [];
    let oldLine = hunk.oldStart;
    let newLine = hunk.newStart;

    for (const line of hunk.lines) {
      const content = line.slice(1);
      if (line.startsWith("+")) {
        lines.push({ type: "added", content, newLineNum: newLine++ });
      } else if (line.startsWith("-")) {
        lines.push({ type: "removed", content, oldLineNum: oldLine++ });
      } else {
        lines.push({ type: "context", content, oldLineNum: oldLine++, newLineNum: newLine++ });
      }
    }

    return { oldStart: hunk.oldStart, oldLines: hunk.oldLines, newStart: hunk.newStart, newLines: hunk.newLines, lines };
  });
}

function getFullFileLines(content: string): DiffLine[] {
  return content.split("\n").map((line, idx) => ({
    type: "context" as const,
    content: line,
    newLineNum: idx + 1,
    oldLineNum: idx + 1,
  }));
}

// ============================================================
// LLM Comment Formatting
// ============================================================

function formatCommentsForLLM(comments: ReviewComment[], changes: Map<string, FileChange>): string {
  const byFile = new Map<string, ReviewComment[]>();
  for (const c of comments) {
    const existing = byFile.get(c.filePath) ?? [];
    existing.push(c);
    byFile.set(c.filePath, existing);
  }

  let msg = "# Code Review Feedback\n\nPlease address the following review comments:\n\n";

  for (const [filePath, fileComments] of byFile) {
    const relativePath = filePath.split("/").slice(-3).join("/");
    const fileChange = changes.get(filePath);

    msg += `## ${relativePath}\n\n`;

    const sorted = fileComments.sort((a, b) => a.lineNumber - b.lineNumber);

    if (fileChange) {
      const hunks = computeDiff(fileChange.originalContent, fileChange.modifiedContent);

      for (const comment of sorted) {
        const relevantHunk = hunks.find((h) => {
          return comment.lineNumber >= h.newStart && comment.lineNumber < h.newStart + h.newLines;
        });

        if (relevantHunk) {
          const snippetLines: string[] = [];
          for (const line of relevantHunk.lines) {
            const lineNum = line.newLineNum ?? line.oldLineNum ?? 0;
            if (Math.abs(lineNum - comment.lineNumber) <= SNIPPET_CONTEXT) {
              const prefix = line.type === "added" ? "+" : line.type === "removed" ? "-" : " ";
              const marker = lineNum === comment.lineNumber ? "  ← 💬" : "";
              snippetLines.push(`${prefix} ${line.content}${marker}`);
            }
          }
          msg += `\`\`\`diff\n${snippetLines.join("\n")}\n\`\`\`\n`;
        } else {
          const lines = fileChange.modifiedContent.split("\n");
          const start = Math.max(0, comment.lineNumber - 3);
          const end = Math.min(lines.length, comment.lineNumber + 2);
          const snippet = lines.slice(start, end).map((l, i) => {
            const num = start + i + 1;
            const marker = num === comment.lineNumber ? "  ← 💬" : "";
            return `  ${l}${marker}`;
          }).join("\n");
          msg += `\`\`\`\n${snippet}\n\`\`\`\n`;
        }

        msg += `**Comment (line ${comment.lineNumber}):** ${comment.text}\n\n`;
      }
    } else {
      for (const c of sorted) {
        msg += `- **Line ${c.lineNumber}**: ${c.text}\n`;
      }
      msg += "\n";
    }
  }

  return msg;
}

// ============================================================
// Review TUI Component
// ============================================================

class ReviewComponent {
  private theme: Theme;
  private onClose: () => void;
  private onSubmit: (comments: ReviewComment[]) => void;
  private store: ReviewStore;
  private changes: FileChange[];
  private fileIndex = 0;
  private cursorLine = 0;
  private scrollOffset = 0;
  private viewMode: ViewMode = "diff";
  private displayLines: DiffLine[] = [];
  private highlightedLines: string[] = [];
  private commentInput: Input | null = null;
  private isAddingComment = false;
  private isSearchingFiles = false;
  private searchInput: Input | null = null;
  private searchResults: number[] = [];
  private searchSelectedIdx = 0;
  private showHelp = false;
  private cachedWidth?: number;
  private cachedLines?: string[];
  private tui: { requestRender: () => void };

  constructor(
    tui: { requestRender: () => void },
    theme: Theme,
    store: ReviewStore,
    onClose: () => void,
    onSubmit: (comments: ReviewComment[]) => void,
  ) {
    this.tui = tui;
    this.theme = theme;
    this.store = store;
    this.changes = store.sortedChanges;
    this.onClose = onClose;
    this.onSubmit = onSubmit;
    this.refreshDisplayLines();
  }

  private get currentFile(): FileChange | undefined {
    return this.changes[this.fileIndex];
  }

  private refreshDisplayLines(): void {
    const file = this.currentFile;
    if (!file) {
      this.displayLines = [];
      this.highlightedLines = [];
      this.invalidate();
      return;
    }

    if (this.viewMode === "diff") {
      const hunks = computeDiff(file.originalContent, file.modifiedContent);
      this.displayLines = hunks.flatMap((h) => h.lines);
      this.highlightedLines = [];
    } else {
      this.displayLines = getFullFileLines(file.modifiedContent);
      this.highlightedLines = file.modifiedContent.split("\n");
    }

    if (this.cursorLine >= this.displayLines.length) {
      this.cursorLine = Math.max(0, this.displayLines.length - 1);
    }
    this.invalidate();
  }

  private reloadChanges(): void {
    this.changes = this.store.sortedChanges;
    this.fileIndex = Math.min(this.fileIndex, Math.max(0, this.changes.length - 1));
    this.cursorLine = 0;
    this.scrollOffset = 0;
    this.refreshDisplayLines();
  }

  private getCommentsForLine(lineNum: number): ReviewComment[] {
    const file = this.currentFile;
    if (!file) return [];
    return this.store.comments.filter(
      (c) => c.filePath === file.path && c.lineNumber === lineNum
    );
  }

  private startAddComment(): void {
    this.isAddingComment = true;
    this.commentInput = new Input({ placeholder: "Enter comment..." });
    this.invalidate();
  }

  private openFileSearch(): void {
    this.isSearchingFiles = true;
    this.searchInput = new Input({ placeholder: "Search files..." });
    this.searchResults = this.changes.map((_, i) => i);
    this.searchSelectedIdx = 0;
    this.invalidate();
  }

  private updateSearchResults(): void {
    if (!this.searchInput) return;
    const query = this.searchInput.getValue().toLowerCase();
    if (!query) {
      this.searchResults = this.changes.map((_, i) => i);
    } else {
      this.searchResults = this.changes
        .map((c, i) => ({ path: c.path.toLowerCase(), idx: i }))
        .filter((c) => c.path.includes(query))
        .map((c) => c.idx);
    }
    this.searchSelectedIdx = Math.min(
      this.searchSelectedIdx,
      Math.max(0, this.searchResults.length - 1)
    );
  }

  private finishFileSearch(select: boolean): void {
    if (select && this.searchResults.length > 0) {
      this.fileIndex = this.searchResults[this.searchSelectedIdx] ?? 0;
      this.cursorLine = 0;
      this.scrollOffset = 0;
      this.refreshDisplayLines();
    }
    this.isSearchingFiles = false;
    this.searchInput = null;
    this.invalidate();
  }

  private finishAddComment(submit: boolean): void {
    if (submit && this.commentInput) {
      const text = this.commentInput.getValue().trim();
      if (text && this.currentFile) {
        const line = this.displayLines[this.cursorLine];
        const lineNum = line?.newLineNum ?? line?.oldLineNum ?? 0;
        const comment: ReviewComment = {
          id: this.store.generateId(),
          filePath: this.currentFile.path,
          lineNumber: lineNum,
          text,
          createdAt: Date.now(),
        };
        this.store.comments.push(comment);

        if (this.store.commentMode === "immediate") {
          this.onSubmit([comment]);
        }
      }
    }
    this.isAddingComment = false;
    this.commentInput = null;
    this.invalidate();
  }

  private deleteCommentAtCursor(): void {
    const line = this.displayLines[this.cursorLine];
    const lineNum = line?.newLineNum ?? line?.oldLineNum ?? 0;
    const file = this.currentFile;
    if (!file) return;

    const idx = this.store.comments.findIndex(
      (c) => c.filePath === file.path && c.lineNumber === lineNum
    );
    if (idx !== -1) {
      this.store.comments.splice(idx, 1);
      this.invalidate();
    }
  }

  // -- Input dispatch --

  handleInput(data: string): void {
    if (this.isAddingComment && this.commentInput) {
      this.handleCommentInput(data);
      return;
    }
    if (this.isSearchingFiles && this.searchInput) {
      this.handleSearchInput(data);
      return;
    }
    this.handleNormalInput(data);
  }

  private handleCommentInput(data: string): void {
    if (matchesKey(data, Key.escape)) {
      this.finishAddComment(false);
    } else if (matchesKey(data, Key.enter)) {
      this.finishAddComment(true);
    } else {
      this.commentInput!.handleInput?.(data);
      this.invalidate();
    }
    this.tui.requestRender();
  }

  private handleSearchInput(data: string): void {
    if (matchesKey(data, Key.escape)) {
      this.finishFileSearch(false);
    } else if (matchesKey(data, Key.enter)) {
      this.finishFileSearch(true);
    } else if (matchesKey(data, Key.ctrl("n")) || matchesKey(data, Key.down)) {
      this.searchSelectedIdx = Math.min(this.searchSelectedIdx + 1, this.searchResults.length - 1);
      this.invalidate();
    } else if (matchesKey(data, Key.ctrl("p")) || matchesKey(data, Key.up)) {
      this.searchSelectedIdx = Math.max(this.searchSelectedIdx - 1, 0);
      this.invalidate();
    } else {
      this.searchInput!.handleInput?.(data);
      this.updateSearchResults();
      this.invalidate();
    }
    this.tui.requestRender();
  }

  private handleNormalInput(data: string): void {
    const maxLine = this.displayLines.length - 1;

    // Navigation
    if (matchesKey(data, "j") || matchesKey(data, Key.down)) {
      this.cursorLine = Math.min(this.cursorLine + 1, maxLine);
      this.invalidate();
    } else if (matchesKey(data, "k") || matchesKey(data, Key.up)) {
      this.cursorLine = Math.max(this.cursorLine - 1, 0);
      this.invalidate();
    } else if (matchesKey(data, "g")) {
      this.cursorLine = 0;
      this.invalidate();
    } else if (matchesKey(data, Key.shift("g"))) {
      this.cursorLine = maxLine;
      this.invalidate();
    } else if (matchesKey(data, Key.ctrl("d"))) {
      this.cursorLine = Math.min(this.cursorLine + PAGE_JUMP, maxLine);
      this.invalidate();
    } else if (matchesKey(data, Key.ctrl("u"))) {
      this.cursorLine = Math.max(this.cursorLine - PAGE_JUMP, 0);
      this.invalidate();
    }
    // File navigation
    else if (matchesKey(data, "n") || matchesKey(data, Key.tab)) {
      if (this.changes.length > 0) {
        this.fileIndex = (this.fileIndex + 1) % this.changes.length;
        this.cursorLine = 0;
        this.scrollOffset = 0;
        this.refreshDisplayLines();
      }
    } else if (matchesKey(data, "p") || matchesKey(data, Key.shift("tab"))) {
      if (this.changes.length > 0) {
        this.fileIndex = (this.fileIndex - 1 + this.changes.length) % this.changes.length;
        this.cursorLine = 0;
        this.scrollOffset = 0;
        this.refreshDisplayLines();
      }
    }
    // Hunk navigation
    else if (matchesKey(data, "]")) {
      for (let i = this.cursorLine + 1; i <= maxLine; i++) {
        if (this.displayLines[i]?.type !== "context") {
          this.cursorLine = i;
          break;
        }
      }
      this.invalidate();
    } else if (matchesKey(data, "[")) {
      for (let i = this.cursorLine - 1; i >= 0; i--) {
        if (this.displayLines[i]?.type !== "context") {
          this.cursorLine = i;
          break;
        }
      }
      this.invalidate();
    }
    // View toggles
    else if (matchesKey(data, "v")) {
      this.viewMode = this.viewMode === "diff" ? "full" : "diff";
      this.refreshDisplayLines();
    } else if (matchesKey(data, "t")) {
      this.store.toggleSourceMode();
      this.reloadChanges();
    } else if (matchesKey(data, "m")) {
      this.store.toggleCommentMode();
      this.invalidate();
    }
    // View height
    else if (matchesKey(data, "+") || matchesKey(data, "=")) {
      this.store.adjustViewHeight(5);
      this.invalidate();
    } else if (matchesKey(data, "-")) {
      this.store.adjustViewHeight(-5);
      this.invalidate();
    }
    // Comments
    else if (matchesKey(data, "c")) {
      this.startAddComment();
    } else if (matchesKey(data, "d")) {
      this.deleteCommentAtCursor();
    }
    // Submit
    else if (matchesKey(data, "s")) {
      if (this.store.comments.length > 0) {
        this.onSubmit([...this.store.comments]);
      }
    }
    // Clear comments
    else if (matchesKey(data, "x")) {
      this.store.clearComments();
      this.invalidate();
    }
    // File search
    else if (matchesKey(data, Key.ctrl("p"))) {
      this.openFileSearch();
    }
    // Help
    else if (matchesKey(data, "?")) {
      this.showHelp = !this.showHelp;
      this.invalidate();
    }
    // Close
    else if (matchesKey(data, "q") || matchesKey(data, Key.escape)) {
      this.onClose();
      return;
    }

    this.tui.requestRender();
  }

  // -- Rendering --

  render(width: number): string[] {
    if (this.cachedLines && this.cachedWidth === width) {
      return this.cachedLines;
    }

    const th = this.theme;
    const lines: string[] = [];

    // Help overlay
    if (this.showHelp) {
      this.cachedLines = this.renderHelp(width);
      this.cachedWidth = width;
      return this.cachedLines;
    }

    // No changes
    if (this.changes.length === 0) {
      lines.push("");
      lines.push(th.fg("dim", `  No changes in ${this.store.sourceMode.toUpperCase()} mode.`));
      lines.push(th.fg("dim", this.store.sourceMode === "agent"
        ? "  The agent hasn't made any edits yet."
        : "  No uncommitted git changes found."));
      lines.push("");
      lines.push(th.fg("muted", "  Press t to toggle source, ? for help, q to close"));
      this.cachedWidth = width;
      this.cachedLines = lines;
      return lines;
    }

    const file = this.currentFile!;
    const relativePath = file.path.split("/").slice(-3).join("/");

    // Header
    const modeIndicator = this.store.commentMode === "immediate" ? "⚡" : "📦";
    const viewIndicator = this.viewMode === "diff" ? "DIFF" : "FULL";
    const sourceIndicator = this.store.sourceMode === "agent" ? "🤖 AGENT" : "📂 GIT";
    const header = `${th.fg("accent", "──")} ${sourceIndicator}: ${th.bold(relativePath)} (${this.fileIndex + 1}/${this.changes.length}) [${viewIndicator}] ${modeIndicator} ${th.fg("accent", "─".repeat(Math.max(0, width - 55)))}`;
    lines.push(truncateToWidth(header, width));

    // Adjust scroll
    if (this.cursorLine < this.scrollOffset) {
      this.scrollOffset = this.cursorLine;
    } else if (this.cursorLine >= this.scrollOffset + this.store.viewHeight) {
      this.scrollOffset = this.cursorLine - this.store.viewHeight + 1;
    }

    // Diff/file content
    const visibleLines = this.displayLines.slice(
      this.scrollOffset,
      this.scrollOffset + this.store.viewHeight
    );

    for (let i = 0; i < this.store.viewHeight; i++) {
      const lineIdx = this.scrollOffset + i;
      const diffLine = visibleLines[i];

      if (!diffLine) {
        lines.push(th.fg("dim", "~"));
        continue;
      }

      const isCursor = lineIdx === this.cursorLine;
      const lineNum = diffLine.newLineNum ?? diffLine.oldLineNum ?? 0;
      const lineNumStr = lineNum.toString().padStart(4);

      let prefix: string;
      let content: string;

      if (this.viewMode === "full" && this.highlightedLines.length > 0) {
        prefix = " ";
        const hlLineIdx = (diffLine.newLineNum ?? 1) - 1;
        content = this.highlightedLines[hlLineIdx] ?? diffLine.content;
      } else {
        switch (diffLine.type) {
          case "added":
            prefix = th.fg("success", "+");
            content = th.fg("success", diffLine.content);
            break;
          case "removed":
            prefix = th.fg("error", "-");
            content = th.fg("error", diffLine.content);
            break;
          default:
            prefix = " ";
            content = th.fg("text", diffLine.content);
        }
      }

      const cursor = isCursor ? th.fg("accent", ">") : " ";
      let line = truncateToWidth(`${cursor} ${th.fg("dim", lineNumStr)} ${prefix} ${content}`, width);

      if (isCursor) {
        line = th.bg("selectedBg", line);
      }

      lines.push(line);

      // Inline comments
      for (const comment of this.getCommentsForLine(lineNum)) {
        lines.push(truncateToWidth(`      ${th.fg("warning", "💬")} ${th.fg("muted", comment.text)}`, width));
      }
    }

    // Comment input
    if (this.isAddingComment && this.commentInput) {
      lines.push(th.fg("accent", "─".repeat(width)));
      lines.push(th.fg("accent", " Add comment (Enter to save, Esc to cancel):"));
      for (const il of this.commentInput.render(width - 2)) {
        lines.push(" " + il);
      }
    }

    // File search
    if (this.isSearchingFiles && this.searchInput) {
      lines.push(th.fg("accent", "─".repeat(width)));
      lines.push(th.fg("accent", " Search files (Enter to select, Esc to cancel):"));
      for (const il of this.searchInput.render(width - 2)) {
        lines.push(" " + il);
      }
      const visible = this.searchResults.slice(0, SEARCH_MAX_RESULTS);
      for (let i = 0; i < visible.length; i++) {
        const idx = visible[i]!;
        const shortPath = this.changes[idx]!.path.split("/").slice(-2).join("/");
        const sel = i === this.searchSelectedIdx;
        lines.push(truncateToWidth(
          (sel ? th.fg("accent", "> " + shortPath) : "  " + th.fg("muted", shortPath)),
          width
        ));
      }
      if (this.searchResults.length > SEARCH_MAX_RESULTS) {
        lines.push(th.fg("dim", `  ... and ${this.searchResults.length - SEARCH_MAX_RESULTS} more`));
      }
      if (this.searchResults.length === 0) {
        lines.push(th.fg("warning", "  No matches"));
      }
    }

    // Footer
    lines.push(th.fg("accent", "─".repeat(width)));
    lines.push(truncateToWidth(
      `${th.fg("muted", "j/k:")} nav  ${th.fg("muted", "n/p:")} files  ${th.fg("muted", "c:")} comment  ${th.fg("muted", "s:")} submit  ${th.fg("muted", "?:")} help  ${th.fg("muted", "q:")} close`,
      width
    ));

    if (this.store.comments.length > 0) {
      lines.push(truncateToWidth(th.fg("warning", `📝 ${this.store.comments.length} comment(s) pending`), width));
    }

    this.cachedWidth = width;
    this.cachedLines = lines;
    return lines;
  }

  private renderHelp(width: number): string[] {
    const th = this.theme;
    const lines: string[] = [];
    const hr = th.fg("accent", "─".repeat(width));

    lines.push(hr);
    lines.push(th.bold("  Code Review - Keybindings"));
    lines.push(hr);
    lines.push("");

    const bindings = [
      ["Navigation", ""],
      ["  j / k / ↑ / ↓", "Move cursor up/down"],
      ["  g / G", "Jump to top / bottom"],
      ["  Ctrl-d / Ctrl-u", "Page down / up"],
      ["  ] / [", "Next / previous hunk"],
      ["", ""],
      ["Files", ""],
      ["  n / Tab", "Next file"],
      ["  p / Shift-Tab", "Previous file"],
      ["  Ctrl-P", "Search files"],
      ["", ""],
      ["View", ""],
      ["  v", "Toggle diff / full file view"],
      ["  t", "Toggle agent / git source"],
      ["  + / -", "Increase / decrease view height"],
      ["", ""],
      ["Comments", ""],
      ["  c", "Add comment at cursor"],
      ["  d", "Delete comment at cursor"],
      ["  m", "Toggle immediate / batch mode"],
      ["  s", "Submit all comments to LLM"],
      ["", ""],
      ["Other", ""],
      ["  x", "Clear all comments"],
      ["  ?", "Toggle this help"],
      ["  q / Esc", "Close review"],
    ];

    for (const [key, desc] of bindings) {
      if (!key && !desc) {
        lines.push("");
      } else if (!desc) {
        lines.push(th.bold(`  ${key}`));
      } else {
        lines.push(`  ${th.fg("accent", key!.padEnd(22))} ${th.fg("muted", desc)}`);
      }
    }

    lines.push("");
    lines.push(hr);
    lines.push(th.fg("muted", "  Press ? to close help"));

    return lines.map((l) => truncateToWidth(l, width));
  }

  invalidate(): void {
    this.cachedWidth = undefined;
    this.cachedLines = undefined;
  }
}

// ============================================================
// Extension Entry Point
// ============================================================

export default function (pi: ExtensionAPI) {
  const store = new ReviewStore();

  // -- Status bar helper --

  function updateStatus(ctx: { ui: { setStatus: (id: string, text: string | undefined) => void; theme: Theme } }): void {
    const count = store.changes.size;
    if (count > 0) {
      const icon = store.sourceMode === "agent" ? "🤖" : "📂";
      ctx.ui.setStatus("code-review", ctx.ui.theme.fg("muted", `${icon} ${count} file(s) to review`));
    } else {
      ctx.ui.setStatus("code-review", undefined);
    }
  }

  // -- Load git changes on session start --

  pi.on("session_start", async (_event, ctx) => {
    await store.loadFromGit(ctx.cwd);
    updateStatus(ctx);
  });

  // -- Change tracking: capture before/after for agent edits --

  pi.on("tool_call", async (event, ctx) => {
    if (isToolCallEventType("edit", event) || isToolCallEventType("write", event)) {
      const filePath = resolve(ctx.cwd, event.input.path.replace(/^@/, ""));
      try {
        const content = await readFile(filePath, "utf-8");
        store.setPendingRead(event.toolCallId, content);
      } catch {
        store.setPendingRead(event.toolCallId, "");
      }
    }
  });

  pi.on("tool_result", async (event, ctx) => {
    if (event.toolName === "edit" || event.toolName === "write") {
      if (event.isError) {
        store.consumePendingRead(event.toolCallId);
        return;
      }

      const input = event.input as { path: string };
      const filePath = resolve(ctx.cwd, input.path.replace(/^@/, ""));
      const originalContent = store.consumePendingRead(event.toolCallId) ?? "";

      try {
        const modifiedContent = await readFile(filePath, "utf-8");
        store.trackAgentChange(filePath, originalContent, modifiedContent, event.toolCallId);
      } catch {
        // Deleted or inaccessible
      }

      updateStatus(ctx);
    }
  });

  // -- Single command: /review --

  pi.registerCommand("review", {
    description: "Open code review TUI (vim-style navigation, ? for help)",
    handler: async (_args, ctx) => {
      if (!ctx.hasUI) {
        ctx.ui.notify("/review requires interactive mode", "error");
        return;
      }

      // Auto-refresh git changes
      if (store.sourceMode === "git") {
        await store.loadFromGit(ctx.cwd);
      }

      await ctx.ui.custom<void>((tui, theme, _kb, done) => {
        const handleSubmit = (comments: ReviewComment[]) => {
          if (comments.length === 0) return;

          const formatted = formatCommentsForLLM(comments, store.changes);
          pi.sendUserMessage(formatted, { deliverAs: "followUp" });

          // Clear submitted comments
          for (const c of comments) {
            const idx = store.comments.findIndex((sc) => sc.id === c.id);
            if (idx !== -1) store.comments.splice(idx, 1);
          }

          ctx.ui.notify(`Submitted ${comments.length} comment(s) for review`, "success");
          done();
        };

        return new ReviewComponent(tui, theme, store, () => done(), handleSubmit);
      });

      updateStatus(ctx);
    },
  });
}
