/**
 * Formula grammar (Smartsheet-flavoured):
 *   expr     := compare
 *   compare  := concat (("=" | "<>" | "!=" | "<" | ">" | "<=" | ">=") concat)*
 *   concat   := additive ("&" additive)*
 *   additive := term (("+" | "-") term)*
 *   term     := power (("*" | "/") power)*
 *   power    := unary ("^" unary)*
 *   unary    := ("-" | "+") unary | primary
 *   primary  := NUMBER | STRING | TRUE | FALSE | [Column Name](@row)? | [Summary Field]# | NAME "(" args ")" | "(" expr ")"
 */

export type BinaryOp = '+' | '-' | '*' | '/' | '^' | '&' | '=' | '<>' | '<' | '>' | '<=' | '>=';

export type Node =
  | { k: 'num'; v: number }
  | { k: 'str'; v: string }
  | { k: 'bool'; v: boolean }
  | { k: 'ref'; name: string }
  /** {Reference Name}: a named range on another sheet. */
  | { k: 'xref'; name: string }
  /** [Field Name]# or Name#: a sheet summary field. */
  | { k: 'summary'; name: string }
  /** @cell inside a criterion expression: the value being tested. */
  | { k: 'cell' }
  /** [A]:[B] - every row of one or more columns of this sheet. */
  | { k: 'colrange'; from: string; to: string }
  /** [A]@row:[B]@row - the cells of one row from column A to column B. */
  | { k: 'rowrange'; from: string; to: string }
  | { k: 'call'; name: string; args: Node[] }
  | { k: 'unary'; op: '-' | '+'; e: Node }
  | { k: 'bin'; op: BinaryOp; l: Node; r: Node };

type Token =
  | { t: 'num'; v: number; pos: number }
  | { t: 'str'; v: string; pos: number }
  | { t: 'ident'; v: string; pos: number }
  | { t: 'ref'; v: string; pos: number; row: boolean }
  | { t: 'xref'; v: string; pos: number }
  | { t: 'summary'; v: string; pos: number }
  | { t: 'cell'; pos: number }
  | { t: ':'; pos: number }
  | { t: 'op'; v: string; pos: number }
  | { t: '('; pos: number }
  | { t: ')'; pos: number }
  | { t: ','; pos: number }
  | { t: 'eof'; pos: number };

export class FormulaSyntaxError extends Error {
  constructor(message: string, public readonly pos: number) {
    super(message);
    this.name = 'FormulaSyntaxError';
  }
}

export function tokenize(src: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  while (i < src.length) {
    const c = src[i];
    if (/\s/.test(c)) {
      i++;
      continue;
    }
    if (/[0-9.]/.test(c)) {
      const m = /^(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?/.exec(src.slice(i));
      if (!m) throw new FormulaSyntaxError(`Invalid number at ${i}`, i);
      tokens.push({ t: 'num', v: parseFloat(m[0]), pos: i });
      i += m[0].length;
      continue;
    }
    if (c === '"') {
      let j = i + 1;
      let s = '';
      while (j < src.length) {
        if (src[j] === '"') {
          if (src[j + 1] === '"') {
            s += '"';
            j += 2;
            continue;
          }
          break;
        }
        s += src[j++];
      }
      if (j >= src.length) throw new FormulaSyntaxError('Unterminated string', i);
      tokens.push({ t: 'str', v: s, pos: i });
      i = j + 1;
      continue;
    }
    if (c === '[') {
      const end = src.indexOf(']', i + 1);
      if (end < 0) throw new FormulaSyntaxError('Unterminated column reference', i);
      const name = src.slice(i + 1, end).trim();
      if (!name) throw new FormulaSyntaxError('Empty column reference', i);
      const refPos = i;
      i = end + 1;
      if (src[i] === '#') {
        tokens.push({ t: 'summary', v: name, pos: refPos });
        i++;
        continue;
      }
      // Smartsheet-style "@row" suffix means "this row".
      const at = /^@row\b/i.exec(src.slice(i));
      if (at) i += at[0].length;
      tokens.push({ t: 'ref', v: name, pos: refPos, row: !!at });
      continue;
    }
    if (c === '{') {
      const end = src.indexOf('}', i + 1);
      if (end < 0) throw new FormulaSyntaxError('Unterminated cross-sheet reference', i);
      const name = src.slice(i + 1, end).trim();
      if (!name) throw new FormulaSyntaxError('Empty cross-sheet reference', i);
      tokens.push({ t: 'xref', v: name, pos: i });
      i = end + 1;
      continue;
    }
    const cellTok = /^@cell\b/i.exec(src.slice(i));
    if (cellTok) {
      tokens.push({ t: 'cell', pos: i });
      i += cellTok[0].length;
      continue;
    }
    if (c === ':') {
      tokens.push({ t: ':', pos: i });
      i++;
      continue;
    }
    if (/[A-Za-z_]/.test(c)) {
      const m = /^[A-Za-z_][A-Za-z0-9_.]*/.exec(src.slice(i))!;
      const summary = src[i + m[0].length] === '#';
      tokens.push(summary ? { t: 'summary', v: m[0], pos: i } : { t: 'ident', v: m[0].toUpperCase(), pos: i });
      i += m[0].length + (summary ? 1 : 0);
      continue;
    }
    const two = src.slice(i, i + 2);
    if (two === '<>' || two === '<=' || two === '>=' || two === '!=' || two === '==') {
      tokens.push({ t: 'op', v: two === '!=' ? '<>' : two === '==' ? '=' : two, pos: i });
      i += 2;
      continue;
    }
    if ('+-*/^&=<>'.includes(c)) {
      tokens.push({ t: 'op', v: c, pos: i });
      i++;
      continue;
    }
    if (c === '(' || c === ')' || c === ',') {
      tokens.push({ t: c, pos: i });
      i++;
      continue;
    }
    throw new FormulaSyntaxError(`Unexpected character '${c}' at ${i}`, i);
  }
  tokens.push({ t: 'eof', pos: src.length });
  return tokens;
}

export function parseFormula(source: string): Node {
  const src = source.trim().startsWith('=') ? source.trim().slice(1) : source;
  const tokens = tokenize(src);
  let p = 0;
  const peek = () => tokens[p];
  const next = () => tokens[p++];
  const isOp = (...ops: string[]) => {
    const t = peek();
    return t.t === 'op' && ops.includes(t.v);
  };

  function expr(): Node {
    return compare();
  }
  function compare(): Node {
    let l = concat();
    while (isOp('=', '<>', '<', '>', '<=', '>=')) {
      const op = (next() as { v: string }).v as BinaryOp;
      l = { k: 'bin', op, l, r: concat() };
    }
    return l;
  }
  function concat(): Node {
    let l = additive();
    while (isOp('&')) {
      next();
      l = { k: 'bin', op: '&', l, r: additive() };
    }
    return l;
  }
  function additive(): Node {
    let l = term();
    while (isOp('+', '-')) {
      const op = (next() as { v: string }).v as BinaryOp;
      l = { k: 'bin', op, l, r: term() };
    }
    return l;
  }
  function term(): Node {
    let l = power();
    while (isOp('*', '/')) {
      const op = (next() as { v: string }).v as BinaryOp;
      l = { k: 'bin', op, l, r: power() };
    }
    return l;
  }
  function power(): Node {
    let l = unary();
    while (isOp('^')) {
      next();
      l = { k: 'bin', op: '^', l, r: unary() };
    }
    return l;
  }
  function unary(): Node {
    if (isOp('-', '+')) {
      const op = (next() as { v: string }).v as '-' | '+';
      return { k: 'unary', op, e: unary() };
    }
    return primary();
  }
  function primary(): Node {
    const t = next();
    switch (t.t) {
      case 'num':
        return { k: 'num', v: t.v };
      case 'str':
        return { k: 'str', v: t.v };
      case 'xref':
        return { k: 'xref', name: t.v };
      case 'summary':
        return { k: 'summary', name: t.v };
      case 'cell':
        return { k: 'cell' };
      case 'ref': {
        if (peek().t === ':' && tokens[p + 1]?.t === 'ref') {
          next();
          const to = next() as Extract<Token, { t: 'ref' }>;
          return t.row && to.row ? { k: 'rowrange', from: t.v, to: to.v } : { k: 'colrange', from: t.v, to: to.v };
        }
        return { k: 'ref', name: t.v };
      }
      case 'ident': {
        if (peek().t === '(') {
          next();
          const args: Node[] = [];
          if (peek().t !== ')') {
            args.push(expr());
            while (peek().t === ',') {
              next();
              args.push(expr());
            }
          }
          const close = next();
          if (close.t !== ')') throw new FormulaSyntaxError(`Expected ')' at ${close.pos}`, close.pos);
          return { k: 'call', name: t.v, args };
        }
        if (t.v === 'TRUE') return { k: 'bool', v: true };
        if (t.v === 'FALSE') return { k: 'bool', v: false };
        throw new FormulaSyntaxError(`Unknown name '${t.v}' at ${t.pos}. Column names must be in [brackets].`, t.pos);
      }
      case '(': {
        const e = expr();
        const close = next();
        if (close.t !== ')') throw new FormulaSyntaxError(`Expected ')' at ${close.pos}`, close.pos);
        return e;
      }
      default:
        throw new FormulaSyntaxError(`Unexpected ${t.t === 'eof' ? 'end of formula' : `'${'v' in t ? t.v : t.t}'`} at ${t.pos}`, t.pos);
    }
  }

  if (peek().t === 'eof') throw new FormulaSyntaxError('Empty formula', 0);
  const node = expr();
  if (peek().t !== 'eof') {
    const t = peek();
    throw new FormulaSyntaxError(`Unexpected token at ${t.pos}`, t.pos);
  }
  return node;
}

/** Visit a node and all of its descendants. */
export function forEachNode(node: Node, fn: (n: Node) => void): void {
  fn(node);
  if (node.k === 'call') node.args.forEach((a) => forEachNode(a, fn));
  else if (node.k === 'unary') forEachNode(node.e, fn);
  else if (node.k === 'bin') {
    forEachNode(node.l, fn);
    forEachNode(node.r, fn);
  }
}

/** Column names referenced by a formula (deduplicated, original casing). */
export function referencedColumns(formula: string): string[] {
  const out = new Map<string, string>();
  const add = (name: string) => {
    if (!out.has(name.toLowerCase())) out.set(name.toLowerCase(), name);
  };
  forEachNode(parseFormula(formula), (n) => {
    if (n.k === 'ref') add(n.name);
    else if (n.k === 'colrange' || n.k === 'rowrange') {
      add(n.from);
      add(n.to);
    }
  });
  return [...out.values()];
}

/** Cross-sheet reference names ({Name}) used by a formula (deduplicated, original casing). */
export function referencedXRefs(formula: string): string[] {
  const out = new Map<string, string>();
  forEachNode(parseFormula(formula), (n) => {
    if (n.k === 'xref' && !out.has(n.name.toLowerCase())) out.set(n.name.toLowerCase(), n.name);
  });
  return [...out.values()];
}

/** Function names used by a formula (upper-case). */
export function referencedFunctions(formula: string): string[] {
  const out = new Set<string>();
  forEachNode(parseFormula(formula), (n) => {
    if (n.k === 'call') out.add(n.name);
  });
  return [...out];
}

/** Rewrite {Old Name} references to {New Name}, leaving strings and [column] names untouched. */
export function renameXRefInFormula(formula: string, oldName: string, newName: string): string {
  return rewriteBracketed(formula, '{', '}', oldName, newName);
}

/** Rewrite [Old Name] references to [New Name], leaving string literals untouched. */
export function renameColumnInFormula(formula: string, oldName: string, newName: string): string {
  return rewriteBracketed(formula, '[', ']', oldName, newName);
}

/** Rewrite [Old Name]# (or Old#) summary field references, leaving strings and columns untouched. */
export function renameSummaryInFormula(formula: string, oldName: string, newName: string): string {
  const target = oldName.trim().toLowerCase();
  return formula.replace(/"(?:[^"]|"")*"|\{[^}]*\}|\[([^\]]*)\](#?)|([A-Za-z_][A-Za-z0-9_.]*)#/g, (match, bracketed?: string, hash?: string, bare?: string) => {
    const name = bare ?? (hash ? bracketed : undefined);
    return name?.trim().toLowerCase() === target ? `[${newName}]#` : match;
  });
}

function rewriteBracketed(formula: string, open: '[' | '{', close: ']' | '}', oldName: string, newName: string): string {
  let out = '';
  let i = 0;
  const target = oldName.trim().toLowerCase();
  while (i < formula.length) {
    const c = formula[i];
    if (c === '"') {
      let j = i + 1;
      while (j < formula.length) {
        if (formula[j] === '"' && formula[j + 1] === '"') j += 2;
        else if (formula[j] === '"') break;
        else j++;
      }
      out += formula.slice(i, j + 1);
      i = j + 1;
      continue;
    }
    if (c === '[' || c === '{') {
      const closer = c === '[' ? ']' : '}';
      const end = formula.indexOf(closer, i + 1);
      if (end < 0) {
        out += formula.slice(i);
        break;
      }
      const name = formula.slice(i + 1, end);
      const match = c === open && formula[end + 1] !== '#' && name.trim().toLowerCase() === target;
      out += match ? `${open}${newName}${close}` : formula.slice(i, end + 1);
      i = end + 1;
      continue;
    }
    out += c;
    i++;
  }
  return out;
}
