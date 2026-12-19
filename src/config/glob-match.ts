/**
 * Small glob matcher for `"<provider>/<id>"` keys.
 *
 * `*` is any run of characters except "/", `**` any run including "/", `?` one
 * character except "/". Everything else is literal; the whole string must match.
 */
export function compileGlob(pattern: string): (value: string) => boolean {
  const source = pattern
    .split(/(\*\*|\*|\?)/)
    .map((part) => {
      if (part === '**') return '.*';
      if (part === '*') return '[^/]*';
      if (part === '?') return '[^/]';
      return part.replace(/[.+^${}()|[\]\\]/g, '\\$&');
    })
    .join('');
  const re = new RegExp(`^${source}$`, 's');
  return (value) => re.test(value);
}
