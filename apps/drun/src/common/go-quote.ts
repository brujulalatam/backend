/**
 * Port of Go's `strconv.Quote` (the `%q` verb for strings): a double-quoted string literal with
 * Go escape sequences for control and non-printable characters.
 */
export function goQuote(value: string): string {
  let result = '"';
  for (const char of value) {
    const code = char.codePointAt(0) as number;
    switch (char) {
      case '"':
        result += '\\"';
        continue;
      case '\\':
        result += '\\\\';
        continue;
      case '\x07':
        result += '\\a';
        continue;
      case '\b':
        result += '\\b';
        continue;
      case '\f':
        result += '\\f';
        continue;
      case '\n':
        result += '\\n';
        continue;
      case '\r':
        result += '\\r';
        continue;
      case '\t':
        result += '\\t';
        continue;
      case '\v':
        result += '\\v';
        continue;
    }
    if (isGoPrintable(char)) {
      result += char;
    } else if (code < 0x20 || code === 0x7f) {
      result += `\\x${code.toString(16).padStart(2, '0')}`;
    } else if (code < 0x10000) {
      result += `\\u${code.toString(16).padStart(4, '0')}`;
    } else {
      result += `\\U${code.toString(16).padStart(8, '0')}`;
    }
  }
  return `${result}"`;
}

/** Go's `strconv.IsPrint`: letters, marks, numbers, punctuation, symbols and the ASCII space. */
function isGoPrintable(char: string): boolean {
  return char === ' ' || /^[\p{L}\p{M}\p{N}\p{P}\p{S}]$/u.test(char);
}
