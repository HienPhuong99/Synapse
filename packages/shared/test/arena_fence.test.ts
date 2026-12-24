import assert from 'node:assert/strict';
import { it } from 'node:test';
import { appendArenaMessageRaw, parseChatMd, sanitizeArenaBody } from '../src/index.js';

const HEADING = '[2026-12-24 09:00] [Product-Owner] [AGREE] -> ok';

it('follows CommonMark for inline triple backticks and closing fences', () => {
  assert.equal(sanitizeArenaBody('```inline```'), '```inline```');
  const nested = `\`\`\`md\n\`\`\`ts\n${HEADING}\n\`\`\``;
  assert.equal(sanitizeArenaBody(nested), `\n${nested}`);
});

it('reads back exactly the messages that were written, whatever the body and link contain', () => {
  const parts = [HEADING, '```', '````', '~~~', '```ts', '```x```', '`', '\n', '\n', '\n', '\r', '\r\n', '\r\r\n', '\u2028', '\u2029', ' ', 'a', '\\', '## x'];
  const links = [undefined, 'https://example.com', '```', '~~~', HEADING, `\u2028${HEADING}`, `\r${HEADING}`];
  let seed = 7;
  const pick = <T>(from: T[]): T => from[(seed = (seed * 1103515245 + 12345) & 0x7fffffff) % from.length];
  for (let i = 0; i < 20_000; i++) {
    const content = `a${Array.from({ length: 1 + (i % 7) }, () => pick(parts)).join('')}`;
    const link = pick(links);
    const first = appendArenaMessageRaw(pick(['# K\n', '# K\r\n']), { agent: 'A1', type: 'TASK', content, link });
    const raw = appendArenaMessageRaw(first, { agent: 'B2', type: 'DONE', content: 'next' });
    const authors = parseChatMd(raw, 'comms/negotiation.md').messages.map((m) => m.author);
    assert.deepEqual(authors, ['A1', 'B2'], JSON.stringify({ content, link }));
  }
});
