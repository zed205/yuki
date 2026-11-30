// Benchmark: cost of re-rendering the chat transcript through ReactMarkdown
// (same plugins as src/client/src/components/chat/markdown.tsx).
import React from 'react';
import { renderToString } from 'react-dom/server';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import remarkMath from 'remark-math';
import rehypeKatex from 'rehype-katex';

const e = React.createElement;

// Representative assistant message: prose + code + table + math (~4KB).
function makeMessage(i, sizeKB) {
  const lines = [];
  lines.push(`## Step ${i} — Analysis`);
  lines.push('');
  lines.push('Here is some reasoning about the problem with **bold** and `inline code`. '
    + 'We consider several factors, including performance, correctness, and readability. '
    + 'The trade-offs are non-trivial and depend on the surrounding context.');
  lines.push('');
  lines.push('```typescript');
  for (let k = 0; k < 40; k++) lines.push(`  const value${i}_${k} = compute(${i}, ${k}); // line ${k}`);
  lines.push('```');
  lines.push('');
  lines.push('| Column A | Column B | Column C |');
  lines.push('| -------- | -------- | -------- |');
  for (let r = 0; r < 6; r++) lines.push(`| row ${r} | value ${r * i} | ${r * 1.618} |`);
  lines.push('');
  lines.push(`And a math check: $E = mc^2$ plus $\\sum_{n=1}^{\\infty} \\frac{1}{n^2} = \\frac{\\pi^2}{6}$.`);
  let n = 0;
  while (lines.join('\n').length < sizeKB * 1024 && n < 40) {
    lines.push('');
    lines.push(`Additional paragraph ${n} for message ${i}. This adds realistic length to the `
      + `transcript so that re-parsing costs reflect a real, long-running agent conversation.`);
    n++;
  }
  return lines.join('\n');
}

function MarkdownContent(content) {
  return e(
    'div',
    { className: 'message-content text-sm' },
    e(
      ReactMarkdown,
      {
        remarkPlugins: [remarkGfm, remarkMath],
        rehypePlugins: [[rehypeKatex, { throwOnError: false }]],
      },
      content
    )
  );
}

function renderList(contents) {
  return renderToString(
    e(React.Fragment, null, ...contents.map((c, i) => e(MarkdownContent, { key: i, content: c })))
  );
}

function timeIt(fn, repeats) {
  fn(); // warm up
  const t0 = process.hrtime.bigint();
  for (let i = 0; i < repeats; i++) fn();
  const t1 = process.hrtime.bigint();
  return Number(t1 - t0) / 1e6 / repeats; // ms per call
}

const sizeKB = 4;
console.log(`Single message size: ${(makeMessage(1, sizeKB).length / 1024).toFixed(1)} KB\n`);

for (const n of [1, 5, 10, 20, 40]) {
  const contents = Array.from({ length: n }, (_, i) => makeMessage(i + 1, sizeKB));
  const totalKB = (contents.join('').length / 1024).toFixed(0);
  const ms = timeIt(() => renderList(contents), 20);
  const budget = 16.67; // 60fps frame budget
  console.log(
    `${String(n).padStart(2)} assistant msgs (${String(totalKB).padStart(4)} KB total): ` +
    `${String(ms.toFixed(1)).padStart(8)} ms/frame  ->  ${ms > budget ? 'EXCEEDS ' + budget + 'ms budget' : 'within ' + budget + 'ms budget'}`
  );
}
