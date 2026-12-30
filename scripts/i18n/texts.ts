/**
 * The app's visible texts, found in the source (SPEC §8 "Language"): what the
 * build plugin (plugin.ts) swaps for French, and what the check (check.ts)
 * lists. A text is keyed by its English, `{0}`, `{1}` standing for a
 * template's values.
 */
import ts from 'typescript';

export interface Text {
  key: string;
  start: number;
  end: number;
  kind: 'jsx' | 'attr' | 'string' | 'template';
  /** Where a template's values are, in order. */
  values: { start: number; end: number }[];
  line: number;
  /** Sure to be read by a person: a counted noun, or a JSX child. */
  shown: boolean;
}

/** JSX text as React renders it: lines trimmed and joined by one space. */
export function jsxText(raw: string): string {
  const lines = raw.split(/\r?\n/u);
  return lines
    .map((line, i) => {
      let out = line.replace(/\t/gu, ' ');
      if (i > 0) out = out.replace(/^ +/u, '');
      if (i < lines.length - 1) out = out.replace(/ +$/u, '');
      return out;
    })
    .filter((line) => line !== '')
    .join(' ');
}

const NOT_SHOWN_ATTRS =
  /^(className|class|id|key|type|role|to|href|src|name|variant|size|tone|kind|as|d|viewBox|fill|stroke|style|rel|target|htmlFor|autoComplete|inputMode|enterKeyHint|data-.*|aria-(live|hidden|current|controls|labelledby|describedby|haspopup|expanded|pressed|orientation|modal|checked|selected))$/u;

function isTypeOrModule(node: ts.Node): boolean {
  const { parent } = node;
  return (
    ts.isLiteralTypeNode(parent) ||
    ts.isImportDeclaration(parent) ||
    ts.isExportDeclaration(parent) ||
    ts.isExternalModuleReference(parent) ||
    (ts.isCallExpression(parent) && parent.expression.kind === ts.SyntaxKind.ImportKeyword) ||
    (ts.isPropertyAssignment(parent) && parent.name === node) ||
    (ts.isPropertySignature(parent) && parent.name === node) ||
    (ts.isElementAccessExpression(parent) && parent.argumentExpression === node) ||
    ts.isCaseClause(parent) ||
    ts.isEnumMember(parent) ||
    ts.isTaggedTemplateExpression(parent)
  );
}

/** `countNoun(n, 'card')`: the noun is a word of the copy. */
function isCounted({ parent }: ts.Node): boolean {
  return (
    ts.isCallExpression(parent) && /^(countNoun|pluralNoun)$/u.test(parent.expression.getText())
  );
}

/** `{late ? 'late' : 'on time'}` between two tags. */
function isJsxChild(node: ts.Node): boolean {
  let at = node.parent;
  while (
    ts.isConditionalExpression(at) ||
    ts.isParenthesizedExpression(at) ||
    ts.isBinaryExpression(at)
  ) {
    at = at.parent;
  }
  return ts.isJsxExpression(at) && !ts.isJsxAttribute(at.parent);
}

const COMPARE = new Set([
  ts.SyntaxKind.EqualsEqualsEqualsToken,
  ts.SyntaxKind.ExclamationEqualsEqualsToken,
  ts.SyntaxKind.InKeyword,
]);

export function findTexts(code: string, file: string): Text[] {
  const source = ts.createSourceFile(file, code, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const out: Text[] = [];
  const push = (node: ts.Node, kind: Text['kind'], key: string, values: Text['values'] = []) => {
    // French puts a no-break space before ? : ! — a tag's lone one is a text too.
    const mark = kind === 'jsx' && /^[?!:]/u.test(key);
    if (!mark && !/\p{L}/u.test(key.replace(/\{\d+\}/gu, ''))) return;
    const start = kind === 'jsx' ? node.pos : node.getStart(source);
    out.push({
      key,
      start,
      end: node.end,
      kind,
      values,
      line: source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1,
      shown: kind === 'jsx' || isCounted(node) || isJsxChild(node),
    });
  };
  const visit = (node: ts.Node): void => {
    if (ts.isJsxText(node)) {
      const key = jsxText(node.text);
      if (key.trim() !== '') push(node, 'jsx', key);
    } else if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
      const { parent } = node;
      const compared = ts.isBinaryExpression(parent) && COMPARE.has(parent.operatorToken.kind);
      if (!isTypeOrModule(node) && !compared) {
        if (ts.isJsxAttribute(parent)) {
          if (!NOT_SHOWN_ATTRS.test(parent.name.getText(source))) push(node, 'attr', node.text);
        } else push(node, 'string', node.text);
      }
    } else if (ts.isTemplateExpression(node) && !isTypeOrModule(node)) {
      let key = node.head.text;
      const values: Text['values'] = [];
      node.templateSpans.forEach((span, i) => {
        values.push({ start: span.expression.getStart(source), end: span.expression.end });
        key += `{${i}}${span.literal.text}`;
      });
      push(node, 'template', key, values);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return out;
}

/** Whether a text looks like words for a person, not a code, a class or a key. */
export function looksShown(text: Text): boolean {
  if (text.shown) return true;
  const words = text.key.replace(/\{\d+\}/gu, ' ').trim();
  if (/^(--|\.[a-z]|#|\/|https?:|matmind|var\()/u.test(words)) return false;
  if (/[a-z]__|--[a-z]|^k-|^[a-z]+(-[a-z0-9]+)+$/u.test(words)) return false;
  if (/^\p{Lu}[\p{L}’'…]/u.test(words)) return true;
  return /\p{L}{2,}[,.:;!?…]? \p{L}/u.test(words) || /^[?!…]/u.test(words);
}
