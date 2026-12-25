import { Edge, ExtractionError, ExtractionResult, Node, NodeKind, UnresolvedReference } from '../types';
import { generateNodeId } from './tree-sitter-helpers';

/**
 * KernelBuildExtractor — parses Linux kernel build & configuration files:
 *  - `Kconfig` / `Kconfig.*` (`Kconfig.ext`, etc.)
 *  - `Makefile` / `Makefile.*` / `Kbuild` / `Kbuild.*`
 *  - `BUILD` / `BUILD.bazel` / `*.bzl` (Bazel / Kleaf)
 *  - `build.config.*` and `*_defconfig`
 */
export class KernelBuildExtractor {
  private filePath: string;
  private source: string;
  private nodes: Node[] = [];
  private edges: Edge[] = [];
  private unresolvedReferences: UnresolvedReference[] = [];
  private errors: ExtractionError[] = [];

  constructor(filePath: string, source: string) {
    this.filePath = filePath;
    this.source = source;
  }

  extract(): ExtractionResult {
    const startTime = Date.now();
    const fileNode = this.createFileNode();

    try {
      const base = (this.filePath.replace(/\\/g, '/').split('/').pop() || '').toLowerCase();

      if (base === 'kconfig' || base.startsWith('kconfig.')) {
        this.extractKconfig(fileNode.id);
      } else if (base === 'makefile' || base.startsWith('makefile.') || base === 'kbuild' || base.startsWith('kbuild.')) {
        this.extractMakefile(fileNode.id);
      } else if (base === 'build' || base === 'build.bazel' || base.endsWith('.bzl')) {
        this.extractBazel(fileNode.id);
      } else if (base.startsWith('build.config.') || base.endsWith('_defconfig')) {
        this.extractKeyValue(fileNode.id);
      }
    } catch (error) {
      this.errors.push({
        message: `Kernel build extraction error: ${error instanceof Error ? error.message : String(error)}`,
        severity: 'error',
        code: 'parse_error',
      });
    }

    return {
      nodes: this.nodes,
      edges: this.edges,
      unresolvedReferences: this.unresolvedReferences,
      errors: this.errors,
      durationMs: Date.now() - startTime,
    };
  }

  private createFileNode(): Node {
    const lines = this.source.split('\n');
    const id = generateNodeId(this.filePath, 'file', this.filePath, 1);
    const node: Node = {
      id,
      kind: 'file',
      name: this.filePath.split('/').pop() || this.filePath,
      qualifiedName: this.filePath,
      filePath: this.filePath,
      language: 'properties',
      startLine: 1,
      endLine: lines.length || 1,
      startColumn: 0,
      endColumn: lines[lines.length - 1]?.length ?? 0,
      updatedAt: Date.now(),
    };
    this.nodes.push(node);
    return node;
  }

  private addNode(fileNodeId: string, kind: NodeKind, name: string, startLine: number, endLine: number, signature?: string): Node {
    const id = generateNodeId(this.filePath, kind, name, startLine);
    const node: Node = {
      id,
      kind,
      name,
      qualifiedName: `${this.filePath}::${name}`,
      filePath: this.filePath,
      language: 'properties',
      startLine,
      endLine,
      startColumn: 0,
      endColumn: 0,
      signature,
      isExported: true,
      updatedAt: Date.now(),
    };
    this.nodes.push(node);
    this.edges.push({ source: fileNodeId, target: id, kind: 'contains', line: startLine, column: 0 });
    return node;
  }

  private addRef(fromNodeId: string, referenceName: string, referenceKind: UnresolvedReference['referenceKind'], line: number): void {
    const trimmed = referenceName.trim();
    if (!trimmed) return;
    this.unresolvedReferences.push({ fromNodeId, referenceName: trimmed, referenceKind, line, column: 0 });
  }

  private extractKconfig(fileNodeId: string): void {
    const lines = this.source.split('\n');
    let currentOwnerId = fileNodeId;

    for (let i = 0; i < lines.length; i++) {
      const lineNo = i + 1;
      const line = lines[i]!.replace(/#.*$/, '').trim();
      if (!line) continue;

      const srcMatch = /^source\s+"?([^"\s]+)"?/.exec(line);
      if (srcMatch) {
        const node = this.addNode(fileNodeId, 'import', srcMatch[1]!, lineNo, lineNo, line);
        this.addRef(node.id, srcMatch[1]!, 'imports', lineNo);
        continue;
      }

      const cfgMatch = /^(?:menuconfig|config)\s+([A-Za-z0-9_]+)/.exec(line);
      if (cfgMatch) {
        const sym = `CONFIG_${cfgMatch[1]!}`;
        const node = this.addNode(fileNodeId, 'constant', sym, lineNo, lineNo, line);
        currentOwnerId = node.id;
        continue;
      }

      const menuMatch = /^menu\s+"([^"]+)"/.exec(line);
      if (menuMatch) {
        const node = this.addNode(fileNodeId, 'module', menuMatch[1]!, lineNo, lineNo, line);
        currentOwnerId = node.id;
        continue;
      }

      const depMatch = /^(?:depends\s+on|select|imply)\s+(.+)$/.exec(line);
      if (depMatch) {
        for (const sym of depMatch[1]!.matchAll(/\b([A-Z][A-Z0-9_]{2,})\b/g)) {
          this.addRef(currentOwnerId, `CONFIG_${sym[1]!}`, 'references', lineNo);
        }
      }
    }
  }

  private extractMakefile(fileNodeId: string): void {
    const raw = this.source.split('\n');
    let buf = '';
    let start = 1;

    const flush = (text: string, startLine: number, endLine: number) => {
      const inc = /^-?include\s+(.+)$/.exec(text);
      if (inc) {
        for (const t of inc[1]!.trim().split(/\s+/)) {
          if (!t) continue;
          const n = this.addNode(fileNodeId, 'import', t, startLine, endLine, text.slice(0, 140));
          this.addRef(n.id, t, 'imports', startLine);
        }
        return;
      }

      const objMatch = /^(obj|lib|hostprogs|always)-\$\((CONFIG_[A-Za-z0-9_]+)\)\s*[:+?]?=\s*(.+)$/.exec(text);
      if (objMatch) {
        const cfg = objMatch[2]!;
        const rhs = objMatch[3]!.trim();
        const n = this.addNode(fileNodeId, 'constant', cfg, startLine, endLine, `${objMatch[1]}-$(${cfg}) += ${rhs.slice(0, 100)}`);
        this.addRef(n.id, cfg, 'references', startLine);
        for (const target of rhs.split(/\s+/)) {
          if (!target || target.startsWith('$(')) continue;
          const cTarget = target.endsWith('.o') ? target.slice(0, -2) + '.c' : target;
          this.addRef(n.id, cTarget, 'references', startLine);
        }
        return;
      }

      const assign = /^([A-Za-z_][A-Za-z0-9_.-]*)\s*(:=|\+=|\?=|=)\s*(.*)$/.exec(text);
      if (assign) {
        this.addNode(fileNodeId, 'constant', assign[1]!, startLine, endLine, `${assign[1]} ${assign[2]} ${assign[3]!.slice(0, 100)}`);
      }
    };

    for (let i = 0; i < raw.length; i++) {
      const lineNo = i + 1;
      const cleaned = raw[i]!.replace(/#.*$/, '').replace(/\s+$/, '');
      if (buf === '') start = lineNo;
      if (cleaned.endsWith('\\')) {
        buf += cleaned.slice(0, -1) + ' ';
      } else {
        buf += cleaned;
        if (buf.trim()) flush(buf.trim(), start, lineNo);
        buf = '';
      }
    }
    if (buf.trim()) flush(buf.trim(), start, raw.length);
  }

  private lineOfOffset(offset: number): number {
    let line = 1;
    for (let i = 0; i < offset && i < this.source.length; i++) {
      if (this.source.charCodeAt(i) === 10) line++;
    }
    return line;
  }

  private extractBazel(fileNodeId: string): void {
    const clean = this.source.replace(/#.*$/gm, '');

    const loadRe = /\bload\s*\(\s*"([^"]+)"([\s\S]*?)\)/g;
    let m: RegExpExecArray | null;
    while ((m = loadRe.exec(clean)) !== null) {
      const line = this.lineOfOffset(m.index);
      const node = this.addNode(fileNodeId, 'import', m[1]!, line, line, `load("${m[1]}")`);
      this.addRef(node.id, m[1]!, 'imports', line);
      for (const sym of (m[2] || '').matchAll(/"([^"]+)"/g)) {
        this.addRef(node.id, sym[1]!, 'references', line);
      }
    }

    const defRe = /^def\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(/gm;
    while ((m = defRe.exec(clean)) !== null) {
      const line = this.lineOfOffset(m.index);
      this.addNode(fileNodeId, 'function', m[1]!, line, line, `def ${m[1]}(...)`);
    }

    const callRe = /^[ \t]*(?:[A-Za-z_][A-Za-z0-9_]*\s*=\s*)?([a-zA-Z_][a-zA-Z0-9_]*)\s*\(/gm;
    while ((m = callRe.exec(clean)) !== null) {
      const rule = m[1]!;
      if (rule === 'load' || rule === 'def' || rule === 'if' || rule === 'for') continue;
      const bodyStart = m.index + m[0].length;
      let depth = 1;
      let i = bodyStart;
      let inStr: string | null = null;
      while (i < clean.length && depth > 0) {
        const ch = clean[i]!;
        if (inStr) {
          if (ch === '\\') { i += 2; continue; }
          if (ch === inStr) inStr = null;
        } else {
          if (ch === '"' || ch === "'") inStr = ch;
          else if (ch === '(') depth++;
          else if (ch === ')') depth--;
        }
        i++;
      }
      if (depth !== 0) continue;
      const body = clean.slice(bodyStart, i - 1);
      const nameMatch = /\bname\s*=\s*"([^"]+)"/.exec(body);
      if (nameMatch) {
        const line = this.lineOfOffset(m.index);
        this.addNode(fileNodeId, 'module', nameMatch[1]!, line, line, `${rule}(name="${nameMatch[1]}")`);
      }
      callRe.lastIndex = i;
    }
  }

  private extractKeyValue(fileNodeId: string): void {
    const lines = this.source.split('\n');
    for (let i = 0; i < lines.length; i++) {
      const lineNo = i + 1;
      const line = lines[i]!.trim();
      if (!line || line.startsWith('#')) continue;
      const eq = line.indexOf('=');
      if (eq <= 0) continue;
      const key = line.slice(0, eq).trim();
      const val = line.slice(eq + 1).trim();
      this.addNode(fileNodeId, 'property', key, lineNo, lineNo, `${key}=${val.slice(0, 120)}`);
    }
  }
}
