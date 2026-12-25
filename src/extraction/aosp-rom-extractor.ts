import { Edge, ExtractionError, ExtractionResult, Node, NodeKind, UnresolvedReference } from '../types';
import { generateNodeId } from './tree-sitter-helpers';
import { parseTree, findNodeAtLocation, Node as JsonNode } from 'jsonc-parser';

const MAX_JSON_BYTES = 512 * 1024;

/**
 * AospRomExtractor — parses AOSP / Custom ROM configuration and build files:
 *  - Makefiles (`*.mk`: BoardConfig.mk, device.mk, AndroidProducts.mk, Android.mk)
 *  - Soong blueprints (`*.bp`: Android.bp)
 *  - Property files (`*.prop`)
 *  - Init scripts (`*.rc`: init.*.rc)
 *  - SELinux policies & contexts (`*.te`, `*_contexts`)
 *  - Vendor blob lists (`proprietary-files*.txt`)
 *  - ROM JSON & dependency manifests (`*.json`, `*.dependencies`)
 */
export class AospRomExtractor {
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
      const normalized = this.filePath.replace(/\\/g, '/');
      const base = (normalized.split('/').pop() || '').toLowerCase();

      if (base.endsWith('.mk')) {
        this.extractMakefile(fileNode.id);
      } else if (base.endsWith('.bp')) {
        this.extractSoongBp(fileNode.id);
      } else if (base.endsWith('.prop')) {
        this.extractPropFile(fileNode.id);
      } else if (base.endsWith('.rc')) {
        this.extractInitRc(fileNode.id);
      } else if (base.endsWith('.te')) {
        this.extractSelinuxTe(fileNode.id);
      } else if (/^(file|genfs|property|service|hwservice|vndservice|seapp)_contexts$/i.test(base)) {
        this.extractSelinuxContexts(fileNode.id);
      } else if (/^proprietary-files(?:-[^.]+)?\.txt$/i.test(base)) {
        this.extractProprietaryFiles(fileNode.id);
      } else if (base.endsWith('.json') || base.endsWith('.dependencies')) {
        this.extractJson(fileNode.id);
      }
    } catch (error) {
      this.errors.push({
        message: `AOSP ROM extraction error: ${error instanceof Error ? error.message : String(error)}`,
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

  private addNode(
    fileNodeId: string,
    kind: NodeKind,
    name: string,
    startLine: number,
    endLine: number,
    signature?: string
  ): Node {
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
    this.unresolvedReferences.push({
      fromNodeId,
      referenceName: trimmed,
      referenceKind,
      line,
      column: 0,
    });
  }

  /** Join Makefile `\` line continuations while tracking start/end 1-based line numbers. */
  private logicalMakefileLines(): Array<{ text: string; startLine: number; endLine: number }> {
    const raw = this.source.split('\n');
    const out: Array<{ text: string; startLine: number; endLine: number }> = [];
    let buf = '';
    let start = 1;

    for (let i = 0; i < raw.length; i++) {
      const lineNo = i + 1;
      const line = raw[i]!.replace(/#.*$/, '');
      const trimmedRight = line.replace(/\s+$/, '');
      if (buf === '') start = lineNo;

      if (trimmedRight.endsWith('\\')) {
        buf += trimmedRight.slice(0, -1) + ' ';
      } else {
        buf += trimmedRight;
        if (buf.trim()) {
          out.push({ text: buf.trim(), startLine: start, endLine: lineNo });
        }
        buf = '';
      }
    }
    if (buf.trim()) {
      out.push({ text: buf.trim(), startLine: start, endLine: raw.length });
    }
    return out;
  }

  private extractMakefile(fileNodeId: string): void {
    const stmts = this.logicalMakefileLines();

    for (const { text, startLine, endLine } of stmts) {
      // $(call inherit-product, path/to/file.mk) or inherit-product-if-exists
      const inheritRe = /\$\(call\s+inherit-product(?:-if-exists)?\s*,\s*([^)]+)\)/g;
      let m: RegExpExecArray | null;
      while ((m = inheritRe.exec(text)) !== null) {
        const target = m[1]!.trim();
        const node = this.addNode(fileNodeId, 'import', target, startLine, endLine, text.slice(0, 160));
        this.addRef(node.id, target, 'imports', startLine);
      }

      // include / -include
      const incMatch = /^-?include\s+(.+)$/.exec(text);
      if (incMatch) {
        for (const target of incMatch[1]!.trim().split(/\s+/)) {
          if (!target) continue;
          const node = this.addNode(fileNodeId, 'import', target, startLine, endLine, text.slice(0, 160));
          this.addRef(node.id, target, 'imports', startLine);
        }
        continue;
      }

      // Variable assignments: NAME := VALUE | += | ?= | =
      const assignMatch = /^([A-Za-z_][A-Za-z0-9_]*)\s*(:=|\+=|\?=|=)\s*(.*)$/.exec(text);
      if (!assignMatch) continue;

      const [, varName, op, rhsRaw] = assignMatch;
      const rhs = (rhsRaw ?? '').trim();

      if (varName === 'LOCAL_MODULE' || varName === 'LOCAL_PACKAGE_NAME') {
        if (rhs) {
          this.addNode(fileNodeId, 'module', rhs, startLine, endLine, `${varName} ${op} ${rhs}`);
        }
        continue;
      }

      const varNode = this.addNode(
        fileNodeId,
        'constant',
        varName!,
        startLine,
        endLine,
        `${varName} ${op} ${rhs.slice(0, 120)}`
      );

      if (varName === 'PRODUCT_PACKAGES' || varName === 'LOCAL_SHARED_LIBRARIES' || varName === 'LOCAL_STATIC_LIBRARIES') {
        for (const pkg of rhs.split(/\s+/)) {
          if (pkg && !pkg.startsWith('$(')) this.addRef(varNode.id, pkg, 'references', startLine);
        }
      } else if (varName === 'PRODUCT_SOONG_NAMESPACES' || varName === 'BOARD_VENDOR_SEPOLICY_DIRS' || varName === 'DEVICE_MANIFEST_FILE') {
        for (const p of rhs.split(/\s+/)) {
          if (p && !p.startsWith('$(')) this.addRef(varNode.id, p, 'imports', startLine);
        }
      } else if (varName === 'PRODUCT_COPY_FILES') {
        for (const entry of rhs.split(/\s+/)) {
          const src = entry.split(':')[0];
          if (src && !src.startsWith('$(')) this.addRef(varNode.id, src, 'imports', startLine);
        }
      }
    }
  }

  private static stripCComments(source: string): string {
    const out = source.split('');
    const n = source.length;
    let i = 0;
    let inStr: string | null = null;
    while (i < n) {
      const ch = source[i]!;
      if (inStr) {
        if (ch === '\\') { i += 2; continue; }
        if (ch === inStr) inStr = null;
        i++;
        continue;
      }
      if (ch === '"' || ch === "'") {
        inStr = ch;
        i++;
        continue;
      }
      if (ch === '/' && source[i + 1] === '/') {
        while (i < n && source[i] !== '\n') { out[i] = ' '; i++; }
        continue;
      }
      if (ch === '/' && source[i + 1] === '*') {
        const end = source.indexOf('*/', i + 2);
        const stop = end >= 0 ? end + 2 : n;
        for (let j = i; j < stop; j++) {
          if (source.charCodeAt(j) !== 10) out[j] = ' ';
        }
        i = stop;
        continue;
      }
      i++;
    }
    return out.join('');
  }

  private lineOfOffset(offset: number): number {
    let line = 1;
    for (let i = 0; i < offset && i < this.source.length; i++) {
      if (this.source.charCodeAt(i) === 10) line++;
    }
    return line;
  }

  private extractSoongBp(fileNodeId: string): void {
    const clean = AospRomExtractor.stripCComments(this.source);
    const blockRe = /\b([a-zA-Z_][a-zA-Z0-9_]*)\s*\{/g;
    let match: RegExpExecArray | null;

    while ((match = blockRe.exec(clean)) !== null) {
      const moduleType = match[1]!;
      const bodyStart = match.index + match[0].length;
      let depth = 1;
      let i = bodyStart;
      let inStr = false;
      while (i < clean.length && depth > 0) {
        const ch = clean[i]!;
        if (ch === '"' && clean[i - 1] !== '\\') inStr = !inStr;
        else if (!inStr) {
          if (ch === '{') depth++;
          else if (ch === '}') depth--;
        }
        i++;
      }
      if (depth !== 0) break;

      const body = clean.slice(bodyStart, i - 1);
      const startLine = this.lineOfOffset(match.index);
      const endLine = this.lineOfOffset(i);

      if (moduleType === 'soong_namespace') {
        const nsNode = this.addNode(fileNodeId, 'namespace', 'soong_namespace', startLine, endLine, 'soong_namespace');
        this.extractBpStringArrays(nsNode.id, body, ['imports'], 'imports', startLine);
      } else {
        const nameMatch = /\bname\s*:\s*"([^"]+)"/.exec(body);
        const modName = nameMatch ? nameMatch[1]! : `${moduleType}@L${startLine}`;
        const modNode = this.addNode(fileNodeId, 'module', modName, startLine, endLine, `${moduleType} { name: "${modName}" }`);
        this.extractBpStringArrays(
          modNode.id,
          body,
          ['shared_libs', 'static_libs', 'header_libs', 'defaults', 'vintf_fragments', 'init_rc', 'required'],
          'references',
          startLine
        );
      }

      blockRe.lastIndex = i;
    }
  }

  private extractBpStringArrays(
    fromNodeId: string,
    body: string,
    fields: string[],
    refKind: UnresolvedReference['referenceKind'],
    fallbackLine: number
  ): void {
    for (const field of fields) {
      const arrRe = new RegExp(`\\b${field}\\s*:\\s*\\[([\\s\\S]*?)\\]`, 'g');
      let m: RegExpExecArray | null;
      while ((m = arrRe.exec(body)) !== null) {
        const strRe = /"([^"]+)"/g;
        let sm: RegExpExecArray | null;
        while ((sm = strRe.exec(m[1]!)) !== null) {
          this.addRef(fromNodeId, sm[1]!, refKind, fallbackLine);
        }
      }
      const singleRe = new RegExp(`\\b${field}\\s*:\\s*"([^"]+)"`, 'g');
      while ((m = singleRe.exec(body)) !== null) {
        this.addRef(fromNodeId, m[1]!, refKind, fallbackLine);
      }
    }
  }

  private extractPropFile(fileNodeId: string): void {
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

  private extractInitRc(fileNodeId: string): void {
    const lines = this.source.split('\n');
    let currentOwnerId = fileNodeId;

    for (let i = 0; i < lines.length; i++) {
      const lineNo = i + 1;
      const line = lines[i]!.trim();
      if (!line || line.startsWith('#')) continue;

      const imp = /^import\s+(.+)$/.exec(line);
      if (imp) {
        const target = imp[1]!.trim();
        const node = this.addNode(fileNodeId, 'import', target, lineNo, lineNo, line);
        this.addRef(node.id, target, 'imports', lineNo);
        continue;
      }

      const svc = /^service\s+([^\s]+)\s+([^\s]+)(.*)$/.exec(line);
      if (svc) {
        const [, svcName, binPath] = svc;
        const node = this.addNode(fileNodeId, 'component', svcName!, lineNo, lineNo, `service ${svcName} ${binPath}`);
        this.addRef(node.id, binPath!, 'references', lineNo);
        currentOwnerId = node.id;
        continue;
      }

      const onTrigger = /^on\s+(.+)$/.exec(line);
      if (onTrigger) {
        const node = this.addNode(fileNodeId, 'route', `on ${onTrigger[1]!.trim()}`, lineNo, lineNo, line);
        currentOwnerId = node.id;
        continue;
      }

      const iface = /^interface\s+(?:aidl\s+)?([^\s]+)\s+([^\s]+)/.exec(line);
      if (iface) {
        this.addRef(currentOwnerId, `${iface[1]}::${iface[2]}`, 'implements', lineNo);
      }
    }
  }

  private extractSelinuxTe(fileNodeId: string): void {
    const lines = this.source.split('\n');
    for (let i = 0; i < lines.length; i++) {
      const lineNo = i + 1;
      const line = lines[i]!.replace(/#.*$/, '').trim();
      if (!line) continue;

      const typeDecl = /^(?:type|attribute)\s+([a-zA-Z_][a-zA-Z0-9_]*)/.exec(line);
      if (typeDecl) {
        this.addNode(fileNodeId, 'type_alias', typeDecl[1]!, lineNo, lineNo, line.slice(0, 120));
        continue;
      }

      const halMacro = /^(hal_(?:server|client)_domain|init_daemon_domain|net_domain)\(\s*([a-zA-Z_][a-zA-Z0-9_]*)(?:\s*,\s*([a-zA-Z_][a-zA-Z0-9_]*))?\s*\)/.exec(line);
      if (halMacro) {
        const node = this.addNode(fileNodeId, 'interface', `${halMacro[1]}(${halMacro[2]})`, lineNo, lineNo, line);
        this.addRef(node.id, halMacro[2]!, 'references', lineNo);
        if (halMacro[3]) this.addRef(node.id, halMacro[3], 'references', lineNo);
      }
    }
  }

  private extractSelinuxContexts(fileNodeId: string): void {
    const lines = this.source.split('\n');
    for (let i = 0; i < lines.length; i++) {
      const lineNo = i + 1;
      const line = lines[i]!.replace(/#.*$/, '').trim();
      if (!line) continue;
      const parts = line.split(/\s+/);
      if (parts.length < 2) continue;
      const key = parts[0]!;
      const label = parts[parts.length - 1]!;
      const node = this.addNode(fileNodeId, 'property', key, lineNo, lineNo, `${key} -> ${label}`);
      const typeMatch = /u:object_r:([^:]+):/.exec(label);
      if (typeMatch) this.addRef(node.id, typeMatch[1]!, 'type_of', lineNo);
    }
  }

  private extractProprietaryFiles(fileNodeId: string): void {
    const lines = this.source.split('\n');
    for (let i = 0; i < lines.length; i++) {
      const lineNo = i + 1;
      const line = lines[i]!.replace(/#.*$/, '').trim();
      if (!line) continue;
      const blobSpec = line.split('|')[0]!.split(';')[0]!.replace(/^-/, '').trim();
      if (!blobSpec) continue;
      const srcPath = blobSpec.split(':')[0]!;
      const node = this.addNode(fileNodeId, 'property', srcPath, lineNo, lineNo, line.slice(0, 140));
      const base = srcPath.split('/').pop();
      if (base) this.addRef(node.id, base, 'references', lineNo);
    }
  }

  private extractJson(fileNodeId: string): void {
    if (Buffer.byteLength(this.source, 'utf8') > MAX_JSON_BYTES) return;
    const root = parseTree(this.source);
    if (!root) return;

    const lineSpan = (node: JsonNode): { start: number; end: number } => ({
      start: this.lineOfOffset(node.offset),
      end: this.lineOfOffset(node.offset + Math.max(0, node.length - 1)),
    });

    const getPropString = (obj: JsonNode, keys: string[]): string | undefined => {
      for (const k of keys) {
        const val = findNodeAtLocation(obj, [k]);
        if (val && val.type === 'string' && typeof val.value === 'string' && val.value.trim()) {
          return val.value.trim();
        }
      }
      return undefined;
    };

    if (root.type === 'array' && root.children) {
      for (let i = 0; i < root.children.length; i++) {
        const item = root.children[i]!;
        if (item.type !== 'object') continue;
        const name = getPropString(item, ['target_path', 'repository', 'Name', 'name', 'id']) || `item_${i}`;
        const { start, end } = lineSpan(item);
        const node = this.addNode(fileNodeId, 'module', name, start, end, name);
        const repo = getPropString(item, ['repository']);
        if (repo) this.addRef(node.id, repo, 'imports', start);
      }
      return;
    }

    if (root.type === 'object' && root.children) {
      for (const prop of root.children) {
        if (prop.type !== 'property' || !prop.children || prop.children.length < 2) continue;
        const keyNode = prop.children[0]!;
        const valNode = prop.children[1]!;
        const key = String(keyNode.value ?? '');
        if (!key) continue;

        const { start, end } = lineSpan(prop);
        const sig =
          valNode.type === 'string' || valNode.type === 'number' || valNode.type === 'boolean'
            ? `${key}: ${String(valNode.value)}`
            : `${key}: ${valNode.type === 'array' ? `[${valNode.children?.length ?? 0}]` : '{...}'}`;
        this.addNode(fileNodeId, 'property', key, start, end, sig.slice(0, 140));

        if (valNode.type === 'array' && valNode.children) {
          for (const entry of valNode.children) {
            if (entry.type !== 'object') continue;
            const entryName = getPropString(entry, ['Name', 'name', 'Controller', 'Sensor', 'id']);
            if (entryName) {
              const span = lineSpan(entry);
              this.addNode(fileNodeId, 'module', entryName, span.start, span.end, `${key}: ${entryName}`);
            }
          }
        }
      }
    }
  }
}
