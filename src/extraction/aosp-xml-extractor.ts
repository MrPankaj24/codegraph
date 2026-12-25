import { Edge, ExtractionError, ExtractionResult, Node, NodeKind, UnresolvedReference } from '../types';
import { generateNodeId } from './tree-sitter-helpers';

/**
 * AospXmlExtractor — extracts structured symbols from AOSP / Custom ROM XML
 * files that are not MyBatis mappers:
 *  - VINTF manifests & compatibility matrices (`<manifest`, `<compatibility-matrix`)
 *  - AndroidManifest.xml (`package`, `<activity>`, `<service>`, `<receiver>`, `<provider>`)
 *  - Permissions / feature / audio / config XML (`<permissions`, `<audioPolicyConfiguration`, `<resources`)
 */
export class AospXmlExtractor {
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

  static looksLikeAospXml(filePath: string, source: string): boolean {
    const base = (filePath.replace(/\\/g, '/').split('/').pop() || '').toLowerCase();
    if (
      base === 'androidmanifest.xml' ||
      base.startsWith('mixer_paths') ||
      base.startsWith('audio_policy') ||
      base.startsWith('media_codecs') ||
      base.startsWith('media_profiles')
    ) {
      return true;
    }
    const head = source.slice(0, 8192);
    return /<(?:manifest|compatibility-matrix|permissions|audioPolicyConfiguration|mixer|resources|MediaCodecs|MediaSettings|config|apns)\b/i.test(head);
  }

  extract(): ExtractionResult {
    const startTime = Date.now();
    const fileNode = this.createFileNode();

    try {
      const clean = this.stripXmlComments(this.source);
      const base = (this.filePath.replace(/\\/g, '/').split('/').pop() || '').toLowerCase();

      if (/<compatibility-matrix\b/i.test(clean) || (/<manifest\b/i.test(clean) && /<hal\b/i.test(clean))) {
        this.extractVintf(fileNode.id, clean);
      } else if (base === 'androidmanifest.xml' || (/<manifest\b/i.test(clean) && /\bpackage\s*=/.test(clean))) {
        this.extractAndroidManifest(fileNode.id, clean);
      } else {
        this.extractConfigXml(fileNode.id, clean);
      }
    } catch (error) {
      this.errors.push({
        message: `AOSP XML extraction error: ${error instanceof Error ? error.message : String(error)}`,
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

  private stripXmlComments(source: string): string {
    return source.replace(/<!--[\s\S]*?-->/g, (m) => m.replace(/[^\n]/g, ' '));
  }

  private lineOfOffset(offset: number): number {
    let line = 1;
    for (let i = 0; i < offset && i < this.source.length; i++) {
      if (this.source.charCodeAt(i) === 10) line++;
    }
    return line;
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
      language: 'xml',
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
      language: 'xml',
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

  private extractVintf(fileNodeId: string, clean: string): void {
    const halRe = /<hal\b([^>]*)>([\s\S]*?)<\/hal>/gi;
    let m: RegExpExecArray | null;
    while ((m = halRe.exec(clean)) !== null) {
      const attrs = m[1] || '';
      const body = m[2] || '';
      const format = /\bformat\s*=\s*["']([^"']+)["']/.exec(attrs)?.[1] || 'hal';
      const halName = /<name>\s*([^<\s]+)\s*<\/name>/i.exec(body)?.[1];
      if (!halName) continue;

      const startLine = this.lineOfOffset(m.index);
      const endLine = this.lineOfOffset(m.index + m[0].length);
      const version = /<version>\s*([^<\s]+)\s*<\/version>/i.exec(body)?.[1];
      const sig = version ? `${format} ${halName}@${version}` : `${format} ${halName}`;
      const halNode = this.addNode(fileNodeId, 'interface', halName, startLine, endLine, sig);

      const fqRe = /<fqname>\s*([^<\s]+)\s*<\/fqname>/gi;
      let fqm: RegExpExecArray | null;
      while ((fqm = fqRe.exec(body)) !== null) {
        this.unresolvedReferences.push({
          fromNodeId: halNode.id,
          referenceName: `${halName}::${fqm[1]!}`,
          referenceKind: 'implements',
          line: startLine,
          column: 0,
        });
      }

      const ifaceRe = /<interface>([\s\S]*?)<\/interface>/gi;
      let im: RegExpExecArray | null;
      while ((im = ifaceRe.exec(body)) !== null) {
        const ifaceName = /<name>\s*([^<\s]+)\s*<\/name>/i.exec(im[1]!)?.[1];
        const inst = /<instance>\s*([^<\s]+)\s*<\/instance>/i.exec(im[1]!)?.[1];
        if (ifaceName) {
          this.unresolvedReferences.push({
            fromNodeId: halNode.id,
            referenceName: inst ? `${halName}.${ifaceName}/${inst}` : `${halName}.${ifaceName}`,
            referenceKind: 'implements',
            line: startLine,
            column: 0,
          });
        }
      }
    }
  }

  private extractAndroidManifest(fileNodeId: string, clean: string): void {
    const pkg = /\bpackage\s*=\s*["']([^"']+)["']/.exec(clean)?.[1];
    if (pkg) {
      this.addNode(fileNodeId, 'module', pkg, 1, 1, `package="${pkg}"`);
    }

    const compRe = /<(activity|service|receiver|provider|uses-permission|permission)\b([^>]*)>/gi;
    let m: RegExpExecArray | null;
    while ((m = compRe.exec(clean)) !== null) {
      const tag = m[1]!.toLowerCase();
      const attrs = m[2] || '';
      const name = /\bandroid:name\s*=\s*["']([^"']+)["']/.exec(attrs)?.[1];
      if (!name) continue;
      const line = this.lineOfOffset(m.index);
      const kind: NodeKind = tag === 'permission' || tag === 'uses-permission' ? 'property' : 'component';
      const node = this.addNode(fileNodeId, kind, name, line, line, `<${tag} android:name="${name}">`);
      if (kind === 'component') {
        const fq = name.startsWith('.') && pkg ? `${pkg}${name}` : name;
        this.unresolvedReferences.push({
          fromNodeId: node.id,
          referenceName: fq,
          referenceKind: 'references',
          line,
          column: 0,
        });
      }
    }
  }

  private extractConfigXml(fileNodeId: string, clean: string): void {
    const itemRe = /<(permission|feature|privapp-permissions|allow-in-power-save|assign-permission|library|mixPort|devicePort|module|route|path|ctl|MediaCodec|Quirk|string|bool|integer|integer-array|string-array)\b([^>]*)>/gi;
    let m: RegExpExecArray | null;
    while ((m = itemRe.exec(clean)) !== null) {
      const tag = m[1]!;
      const attrs = m[2] || '';
      const name = /\b(?:name|package|tagName|sink|sources)\s*=\s*["']([^"']+)["']/.exec(attrs)?.[1];
      if (!name) continue;
      const val = /\bvalue\s*=\s*["']([^"']+)["']/.exec(attrs)?.[1];
      const line = this.lineOfOffset(m.index);
      const sig = val !== undefined ? `<${tag} ${name}=${val}>` : `<${tag} ${name}>`;
      const kind: NodeKind = tag.toLowerCase() === 'path' || tag === 'MediaCodec' || tag === 'module' ? 'module' : 'property';
      this.addNode(fileNodeId, kind, name, line, line, sig.slice(0, 140));
    }
  }
}
