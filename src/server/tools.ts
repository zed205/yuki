import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { spawn } from 'child_process';
import TurndownService from 'turndown';
import { getConfig } from './config';
import { memorySave, memoryRead, memoryList, memoryDelete } from './memory';
import { skillList, skillLoad, skillSave, skillDelete } from './skill';
import { runShellCommand } from './shell';
import {
  normalizeLineEndings,
  matchFileLineEndings,
  preserveBom,
  stripBom,
} from './utils/line-endings';
import { applyUnifiedDiff } from './utils/patch';

// Durable cwds: keyed by session/agent so `cd foo` carries forward per agent
// without leaking across concurrent sub-agents.
const shellCwds = new Map<string, string>();

const turndown = new TurndownService({
  headingStyle: 'atx',
  codeBlockStyle: 'fenced',
  emDelimiter: '*',
  bulletListMarker: '-',
  hr: '---',
});

// Drop <img> elements that embed data URIs (base64/svg data blobs) — they
// produce enormous markdown like ![alt](data:image/svg+xml;base64,...).
turndown.addRule('dropDataImages', {
  filter: (node: any) => node.nodeName === 'IMG' && /^data:/i.test(node.getAttribute('src') || ''),
  replacement: () => '',
});

// Strip any remaining markdown image/link references to data: URIs.
function stripDataUris(markdown: string): string {
  return markdown
    .replace(/!?\[[^\]]*\]\(data:[^)]*\)/gi, '')
    .replace(/data:(?:image|audio|video|font)\/[a-zA-Z0-9.+-]+;base64,[A-Za-z0-9+/=]+/gi, '');
}

function globToRegex(pattern: string): RegExp {
  let regexStr = '';
  let i = 0;
  while (i < pattern.length) {
    const c = pattern[i];
    if (c === '*') {
      regexStr += '.*';
    } else if (c === '?') {
      regexStr += '.';
    } else if (c === '{') {
      i++;
      let alternatives = '';
      let depth = 1;
      while (i < pattern.length && depth > 0) {
        if (pattern[i] === '}') depth--;
        else if (pattern[i] === '{') depth++;
        if (depth > 0) alternatives += pattern[i];
        i++;
      }
      const parts = alternatives.split(',').map(p => {
        let s = '';
        for (const ch of p.trim()) {
          if (ch === '*') s += '.*';
          else if (ch === '?') s += '.';
          else if ('.+^${}()|[\\]'.includes(ch)) s += '\\' + ch;
          else s += ch;
        }
        return s;
      });
      regexStr += '(' + parts.join('|') + ')';
    } else if ('.+^${}()|[\\]'.includes(c)) {
      regexStr += '\\' + c;
    } else {
      regexStr += c;
    }
    i++;
  }
  return new RegExp('^' + regexStr + '$');
}

const tempOutputDir = path.join(os.tmpdir(), 'yukiweb-outputs');

function ensureTempDir(): string {
  if (!fs.existsSync(tempOutputDir)) {
    fs.mkdirSync(tempOutputDir, { recursive: true });
  }
  return tempOutputDir;
}

function saveFullOutput(content: string, suffix: string): string {
  const dir = ensureTempDir();
  const filePath = path.join(dir, `output_${Date.now()}_${suffix}.txt`);
  fs.writeFileSync(filePath, content, 'utf-8');
  return filePath;
}

export function truncateOutput(content: string, maxChars: number, label: string): string {
  // maxChars < 0: size control disabled — return full content inline, never save.
  if (maxChars < 0) return content;
  const suffix = label.replace(/[^a-z0-9]/gi, '_').slice(0, 20);

  // maxChars == 0: write full output to disk immediately, no inline preview.
  if (maxChars === 0) {
    const savedPath = saveFullOutput(content, suffix);
    return `[Output written to disk without inline preview. Full output saved to: ${savedPath}. Use read(..., offset, limit) where offset and limit are line numbers to page through it.]`;
  }

  // maxChars > 0: cap output at maxChars characters; overflow is saved to disk.
  if (content.length <= maxChars) return content;
  const savedPath = saveFullOutput(content, suffix);
  const truncated = content.slice(0, maxChars);
  return `${truncated}\n\n[Output truncated at ${maxChars} chars. Full output saved to: ${savedPath}. Use read(..., offset, limit) where offset and limit are line numbers to page through it.]`;
}

function stripHTML(html: string): string {
  return html
    .replace(/<script[^>]*>[\s\S]*?<\/script>/gi, '')
    .replace(/<style[^>]*>[\s\S]*?<\/style>/gi, '')
    .replace(/<nav[^>]*>[\s\S]*?<\/nav>/gi, '')
    .replace(/<footer[^>]*>[\s\S]*?<\/footer>/gi, '')
    .replace(/<header[^>]*>[\s\S]*?<\/header>/gi, '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function buildAccessibilityTree(html: string): string {
  let cleaned = html
    .replace(/<script[^>]*>[\s\S]*?<\/script>/gi, '')
    .replace(/<style[^>]*>[\s\S]*?<\/style>/gi, '')
    .replace(/<!--[\s\S]*?-->/g, '');

  const lines: string[] = [];
  const I = '  ';

  const titleMatch = cleaned.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  if (titleMatch) {
    lines.push(`# ${titleMatch[1].trim()}\n`);
  }

  for (const [tag, role] of Object.entries({ header: 'banner', nav: 'navigation', main: 'main', aside: 'complementary', footer: 'contentinfo', article: 'article', section: 'region', form: 'form' })) {
    const re = new RegExp(`<${tag}(?:\\s[^>]*)?>`, 'gi');
    let m;
    while ((m = re.exec(cleaned)) !== null) {
      const al = m[0].match(/aria-label=["']([^"']*)["']/i);
      lines.push(`${I}[landmark] ${role}${al ? ` "${al[1]}"` : ''}`);
    }
  }

  for (let i = 1; i <= 6; i++) {
    const re = new RegExp(`<h${i}[^>]*>([\s\S]*?)<\\/h${i}>`, 'gi');
    let m;
    while ((m = re.exec(cleaned)) !== null) {
      const t = m[1].replace(/<[^>]+>/g, '').trim();
      if (t) lines.push(`${I.repeat(i)}h${i}: ${t}`);
    }
  }

  const linkRe = /<a[^>]*href="([^"]*)"[^>]*>([\s\S]*?)<\/a>/gi;
  let m;
  while ((m = linkRe.exec(cleaned)) !== null) {
    const t = m[2].replace(/<[^>]+>/g, '').trim();
    if (t && !m[1].startsWith('#') && !t.startsWith('#')) lines.push(`${I}[link] "${t}" -> ${m[1]}`);
  }

  const btnRe = /<(?:button|input)\b[^>]*type=["']?button["']?[^>]*value=["']([^"']*)["'][^>]*\/?>/gi;
  while ((m = btnRe.exec(cleaned)) !== null) lines.push(`${I}[button] "${m[1]}"`);

  const btnTextRe = /<(?:button)[^>]*>([\s\S]*?)<\/button>/gi;
  while ((m = btnTextRe.exec(cleaned)) !== null) {
    const t = m[1].replace(/<[^>]+>/g, '').trim();
    if (t) lines.push(`${I}[button] "${t}"`);
  }

  const inputRe = /<(?:input|textarea|select)\b[^>]*>/gi;
  while ((m = inputRe.exec(cleaned)) !== null) {
    const tm = m[0].match(/type=["']([^"']*)["']/i);
    const nm = m[0].match(/name=["']([^"']*)["']/i);
    const pm = m[0].match(/placeholder=["']([^"']*)["']/i);
    lines.push(`${I}[input] type=${tm ? tm[1] : 'text'}${nm ? ` name="${nm[1]}"` : ''}${pm ? ` placeholder="${pm[1]}"` : ''}`);
  }

  const seenImages = new Set<string>();
  for (const re of [/<img[^>]*src=["']([^"']*)["'][^>]*alt=["']([^"']*)["'][^>]*>/gi, /<img[^>]*alt=["']([^"']*)["'][^>]*src=["']([^"']*)["'][^>]*>/gi]) {
    while ((m = re.exec(cleaned)) !== null) {
      const src = m[2] || m[1];
      const alt = m[1] || m[2];
      if (!seenImages.has(src)) {
        seenImages.add(src);
        lines.push(`${I}[image] alt="${alt || ''}" src=${src.substring(0, 80)}`);
      }
    }
  }

  return lines.length > 0 ? lines.join('\n') : stripHTML(html).substring(0, 5000);
}

export async function toolRead(filePath: string, offset?: number, limit?: number): Promise<string> {
  try {
    const absPath = path.resolve(filePath);
    const stats = fs.statSync(absPath);

    if (stats.isDirectory()) {
      const entries = fs.readdirSync(absPath, { withFileTypes: true });
      const lines = entries.map((e) => (e.isDirectory() ? `${e.name}/` : e.name));
      return lines.join('\n');
    }

    const content = normalizeLineEndings(fs.readFileSync(absPath, 'utf-8'));
    const lines = content.split('\n');
    const maxReadLines = getConfig().maxReadLines ?? 200;
    const maxReadChars = getConfig().maxReadChars ?? 20000;

    // Resolve the line window. maxReadLines caps the number of lines returned
    // (0 = no line cap). An explicit limit is honored but never exceeds it.
    const start = offset !== undefined ? Math.max(0, offset) : 0;
    let count: number;
    if (limit !== undefined) {
      count = Math.max(1, limit);
      if (maxReadLines > 0) count = Math.min(count, maxReadLines);
    } else if (maxReadLines > 0) {
      count = maxReadLines;
    } else {
      count = lines.length;
    }

    if (start >= lines.length) {
      return `[Offset ${start} is past the end of the file (${lines.length} lines).]`;
    }

    const slice = lines.slice(start, start + count);
    const end = Math.min(start + count, lines.length);
    // Line numbers are always on — the model needs them to reference exact
    // lines when paging or calling edit/patch.
    const joined = slice.map((line, i) => `${start + i + 1}: ${line}`).join('\n');

    // maxReadChars caps the total characters returned (0 = no char cap).
    if (maxReadChars > 0 && joined.length > maxReadChars) {
      const savedPath = saveFullOutput(content, `file_${path.basename(absPath)}`);
      const truncated = joined.slice(0, maxReadChars);
      return `${truncated}\n\n[Showing lines ${start + 1}-${end} of ${lines.length}, truncated at ${maxReadChars} chars. Full output saved to: ${savedPath}. Use read(..., offset, limit) where offset and limit are line numbers to page through it.]`;
    }

    return `${joined}\n\n[Showing lines ${start + 1}-${end} of ${lines.length}]`;
  } catch (err: any) {
    return `Error reading file: ${err.message}`;
  }
}

export async function toolWrite(
  filePath: string,
  content: string,
): Promise<string> {
  try {
    const absPath = path.resolve(filePath);
    const dir = path.dirname(absPath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    let out = normalizeLineEndings(content);
    if (fs.existsSync(absPath)) {
      const raw = fs.readFileSync(absPath, 'utf-8');
      // Keep the file's existing line-ending style + BOM so a full rewrite
      // does not flip a CRLF file to LF (or vice versa).
      out = matchFileLineEndings(raw, out);
      out = preserveBom(raw, out);
    }
    fs.writeFileSync(absPath, out, 'utf-8');
    return `File written successfully: ${absPath}`;
  } catch (err: any) {
    return `Error writing file: ${err.message}`;
  }
}

export async function toolEditFile(filePath: string, oldString: string, newString: string): Promise<string> {
  try {
    const absPath = path.resolve(filePath);
    if (!fs.existsSync(absPath)) {
      return `Error: file not found: ${absPath}`;
    }
    if (typeof oldString !== 'string' || oldString.length === 0) {
      return 'Error: oldString must be a non-empty string.';
    }
    const raw = fs.readFileSync(absPath, 'utf-8');
    // Normalise both sides to LF so matching is independent of the file's
    // actual line-ending style (CRLF/LF/CR). The file's original style is
    // re-applied on write, so a CRLF file stays CRLF.
    const content = normalizeLineEndings(stripBom(raw));
    const oldN = normalizeLineEndings(oldString);
    const newN = normalizeLineEndings(newString);
    const idx = content.indexOf(oldN);
    if (idx === -1) {
      return (
        `Error: oldString not found in ${absPath}. Matching is exact and line endings ` +
        `are normalised automatically, so verify the snippet still exists and that ` +
        `indentation/whitespace is identical (use read to view the current content).`
      );
    }
    // Count occurrences so the model can detect ambiguous matches.
    let occurrences = 0;
    for (let pos = content.indexOf(oldN); pos !== -1; pos = content.indexOf(oldN, pos + oldN.length)) {
      occurrences++;
    }
    const updated = content.slice(0, idx) + newN + content.slice(idx + oldN.length);
    let out = matchFileLineEndings(raw, updated);
    out = preserveBom(raw, out);
    fs.writeFileSync(absPath, out, 'utf-8');
    return occurrences > 1
      ? `File updated: ${absPath} (note: oldString matched ${occurrences} times  the first occurrence was replaced)`
      : `File updated: ${absPath}`;
  } catch (err: any) {
    return `Error editing file: ${err.message}`;
  }
}

export async function toolPatchFile(filePath: string, patch: string): Promise<string> {
  try {
    const absPath = path.resolve(filePath);
    if (!fs.existsSync(absPath)) {
      return `Error: file not found: ${absPath}`;
    }
    if (typeof patch !== 'string' || patch.trim().length === 0) {
      return 'Error: patch must be a non-empty unified diff string.';
    }

    const raw = fs.readFileSync(absPath, 'utf-8');
    const result = applyUnifiedDiff(raw, patch);

    if (!result.ok || result.content === undefined) {
      return `Error: patch did not apply cleanly.\n${result.error || 'Unknown error.'}`;
    }

    if (!result.changed) {
      // Context matched but the content is unchanged — leave the file bytes
      // and mtime untouched rather than rewriting an identical file (which
      // would also silently normalise a mixed-ending file on a no-op patch).
      return `Patch applied: ${absPath} (context matched, but no lines were changed)`;
    }

    fs.writeFileSync(absPath, result.content, 'utf-8');
    return `Patch applied successfully: ${absPath}`;
  } catch (err: any) {
    return `Error applying patch: ${err.message}`;
  }
}

export async function toolGlob(pattern: string, rootDir?: string): Promise<string> {
  try {
    const searchDir = rootDir ? path.resolve(rootDir) : process.cwd();
    const results: string[] = [];

    function walk(currentDir: string, patternParts: string[], partIndex: number): void {
      if (partIndex >= patternParts.length) {
        results.push(currentDir);
        return;
      }

      const part = patternParts[partIndex];
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(currentDir, { withFileTypes: true });
      } catch {
        return;
      }

      if (part === '**') {
        for (const entry of entries) {
          const entryPath = path.join(currentDir, entry.name);
          if (entry.isDirectory()) {
            walk(entryPath, patternParts, partIndex);
            walk(entryPath, patternParts, partIndex + 1);
          }
        }
        return;
      }

      const regex = new RegExp('^' + part.replace(/\./g, '\\.').replace(/\*/g, '[^/]*').replace(/\?/g, '[^/]') + '$');

      for (const entry of entries) {
        if (entry.name === '.' || entry.name === '..') continue;
        if (regex.test(entry.name)) {
          const entryPath = path.join(currentDir, entry.name);
          if (part.includes('*') || part.includes('?')) {
            if (partIndex === patternParts.length - 1) {
              results.push(entryPath);
            } else {
              walk(entryPath, patternParts, partIndex + 1);
            }
          } else if (entry.isDirectory() && partIndex < patternParts.length - 1) {
            walk(entryPath, patternParts, partIndex + 1);
          } else if (!entry.isDirectory() || partIndex === patternParts.length - 1) {
            results.push(entryPath);
          }
        }
      }
    }

    const parts = pattern.split('/');
    walk(searchDir, parts, 0);

    if (results.length === 0) return 'No files found.';
    return results.sort().join('\n');
  } catch (err: any) {
    return `Error globbing: ${err.message}`;
  }
}

export async function toolGrep(
  pattern: string,
  rootDir?: string,
  include?: string,
): Promise<string> {
  try {
    const searchDir = rootDir ? path.resolve(rootDir) : process.cwd();
    const regex = new RegExp(pattern);
    const includeRegex = include ? globToRegex(include) : null;
    const results: string[] = [];

    function walk(currentDir: string): void {
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(currentDir, { withFileTypes: true });
      } catch {
        return;
      }

      for (const entry of entries) {
        if (entry.name === '.' || entry.name === '..') continue;
        if (entry.name === 'node_modules') continue;
        if (entry.name === '.git') continue;

        const entryPath = path.join(currentDir, entry.name);

        if (entry.isDirectory()) {
          walk(entryPath);
        } else if (!includeRegex || includeRegex.test(entry.name)) {
          try {
            const content = normalizeLineEndings(fs.readFileSync(entryPath, 'utf-8'));
            const lines = content.split('\n');
            for (let i = 0; i < lines.length; i++) {
              if (regex.test(lines[i])) {
                results.push(`${entryPath}:${i + 1}: ${lines[i]}`);
              }
            }
          } catch {
            // Skip binary files
          }
        }
      }
    }

    walk(searchDir);

    if (results.length === 0) return 'No matches found.';
    const maxChars = getConfig().maxToolOutputChars ?? 20000;
    return truncateOutput(results.join('\n'), maxChars, 'grep output');
  } catch (err: any) {
    return `Error grepping: ${err.message}`;
  }
}

const PYTHON_DIR = path.join(__dirname, '..', '..', 'python');
const RESIZE_SCRIPT = path.join(PYTHON_DIR, 'resize_image.py');

const IMAGE_EXTENSIONS = new Set([
  '.jpg', '.jpeg', '.png', '.gif', '.webp', '.bmp', '.svg', '.tiff', '.tif',
]);

/**
 * View an image file from disk. Resizes to match desktop screenshot rules
 * (800px max dimension, JPEG quality 50) so token usage stays consistent.
 * Relative paths are resolved against the project directory if provided.
 */
export async function toolViewImage(filePath: string, projectPath?: string): Promise<string> {
  try {
    const baseDir = projectPath || process.cwd();
    const absPath = path.resolve(baseDir, filePath);
    if (!fs.existsSync(absPath)) {
      return `Error: File not found: ${absPath}`;
    }

    const ext = path.extname(absPath).toLowerCase();
    if (!IMAGE_EXTENSIONS.has(ext)) {
      return `Error: Unsupported image format '${ext}'. Supported formats: ${[...IMAGE_EXTENSIONS].join(', ')}`;
    }

    const stats = fs.statSync(absPath);
    if (stats.size === 0) {
      return 'Error: Image file is empty.';
    }

    const maxFileSize = 10 * 1024 * 1024;
    if (stats.size > maxFileSize) {
      return `Error: Image file too large (${(stats.size / 1024 / 1024).toFixed(1)}MB). Maximum supported size is 10MB.`;
    }

    // Resize to match desktop screenshot rules (1024px max dim, PNG)
    // so token usage stays consistent with screenshots.
    return new Promise<string>((resolve) => {
      const proc = spawn('python', [RESIZE_SCRIPT, absPath, '1024']);

      let stdout = '';
      proc.stdout.on('data', (data) => { stdout += data.toString(); });
      proc.stderr.on('data', (data) => {
        // Silently ignore Python warnings
      });

      proc.on('close', (code) => {
        if (code !== 0) {
          resolve(`Error: Failed to process image. The Python resize script exited with code ${code}.`);
          return;
        }
        resolve(`data:image/png;base64,${stdout.trim()}`);
      });
    });
  } catch (err: any) {
    return `Error reading image: ${err.message}`;
  }
}

export async function toolShell(command: string, cwd?: string, scope?: string, defaultCwd?: string): Promise<string> {
  // Durable cwd is scoped per agent/session: two agents running `cd` at the same
  // time must not change each other's working directory. Explicit `cwd` wins;
  // otherwise the agent's persisted cwd, then its project directory.
  const key = scope || 'default';
  const resolvedCwd = cwd || shellCwds.get(key) || defaultCwd || process.cwd();
  const maxChars = getConfig().maxToolOutputChars ?? 20000;

  try {
    const result = await runShellCommand(command, resolvedCwd, 30000);

    // Persist the directory we ended up in, so `cd` carries across calls.
    shellCwds.set(key, result.cwd);

    // Assemble everything the model needs to diagnose a failure — stdout,
    // stderr, spawn/timeout errors and the exit code — into one message, then
    // run it through the normal truncation path so large error output is saved
    // to disk just like any other tool result.
    const parts: string[] = [];
    if (result.stdout) parts.push(result.stdout);
    if (result.stderr) parts.push(`STDERR:\n${result.stderr}`);
    if (result.error) parts.push(result.error);
    if (result.exitCode) parts.push(`(exit code ${result.exitCode})`);
    if (parts.length === 0) parts.push('(no output)');

    return truncateOutput(parts.join('\n\n'), maxChars, 'shell output');
  } catch (err: any) {
    // Unexpected failures (e.g. the shell could not be spawned) still return
    // the error text, routed through the same truncation logic.
    return truncateOutput(`Command failed:\n${err?.message || String(err)}`, maxChars, 'shell error');
  }
}

interface SearchResult {
  title: string;
  url: string;
  snippet: string;
}

async function searchExa(query: string, numResults: number = 8): Promise<SearchResult[]> {
  const config = getConfig();
  const apiKey = config.search?.exaApiKey || process.env.EXA_API_KEY;
  if (!apiKey) {
    throw new Error('Exa API key is not configured. Add it to the search config or EXA_API_KEY env var.');
  }

  const response = await fetch('https://api.exa.ai/search', {
    method: 'POST',
    headers: {
      'x-api-key': apiKey,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      query,
      numResults: Math.min(numResults, 50),
      type: 'auto',
    }),
    signal: AbortSignal.timeout(15000),
  });

  if (!response.ok) {
    throw new Error(`Exa returned status ${response.status}: ${await response.text()}`);
  }

  const data = await response.json();
  const results: SearchResult[] = [];

  for (const item of (data.results || []).slice(0, numResults)) {
    results.push({
      title: normalizeLineEndings(item.title || ''),
      url: item.url || '',
      snippet: normalizeLineEndings(item.text || ''),
    });
  }

  return results;
}
function formatSearchResults(results: SearchResult[], query: string): string {
  if (results.length === 0) return `No search results found for "${query}".`;
  const lines = results.map((r, i) =>
    `${i + 1}. ${r.title}\n   URL: ${r.url}\n   ${r.snippet}`
  );
  return `Search results for "${query}":\n\n${lines.join('\n\n')}`;
}

export async function toolWebSearch(query: string, numResults?: number): Promise<string> {
  if (!query || !query.trim()) return 'Please provide a search query.';

  const count = Math.min(Math.max(numResults || 20, 1), 50);

  try {
    const results = await searchExa(query, count);
    return formatSearchResults(results, query);
  } catch (err: any) {
    return `Web search error: ${err.message}`;
  }
}

function buildBrowserHeaders(): Record<string, string> {
  return {
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/132.0.0.0 Safari/537.36',
    'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8',
    'Accept-Language': 'en-US,en;q=0.9',
    'Accept-Encoding': 'gzip, deflate, br',
    'Sec-Ch-Ua': '"Not A(Brand";v="99", "Chromium";v="132", "Google Chrome";v="132"',
    'Sec-Ch-Ua-Mobile': '?0',
    'Sec-Ch-Ua-Platform': '"Windows"',
    'Sec-Fetch-Dest': 'document',
    'Sec-Fetch-Mode': 'navigate',
    'Sec-Fetch-Site': 'none',
    'Sec-Fetch-User': '?1',
    'Upgrade-Insecure-Requests': '1',
    'DNT': '1',
    'Connection': 'keep-alive',
    'Cache-Control': 'max-age=0',
  };
}

export async function toolWebFetch(url: string, format?: string): Promise<string> {
  try {
    new URL(url);
  } catch {
    return `Invalid URL: ${url}`;
  }

  try {
    const response = await fetch(url, {
      headers: buildBrowserHeaders(),
      signal: AbortSignal.timeout(15000),
    });

    if (!response.ok) {
      return `Fetch failed with status ${response.status} ${response.statusText}`;
    }

    const contentType = response.headers.get('content-type') || '';
    const isBinary = /^(application\/(pdf|zip|gzip|x-zip|x-tar|x-gzip|octet-stream)|image\/|audio\/|video\/)/i.test(contentType);

    // Normalise line endings  servers (especially on Windows) may serve
    // CRLF, and fetched text goes straight into the model context.
    const html = normalizeLineEndings(await response.text());

    // Detect binary content that wasn't caught by Content-Type (PDF magic bytes, null bytes)
    const detectedBinary = /^%PDF-/i.test(html.trim()) || html.indexOf('\x00') !== -1;

    // Save binary content to disk — no inline preview
    if (isBinary || detectedBinary) {
      const urlExt = url.split('.').pop()?.split('?')[0]?.toLowerCase() || 'bin';
      const savedPath = saveFullOutput(html, `fetch_${urlExt || 'bin'}`);
      const sizeLabel = contentType || `application/${urlExt || 'octet-stream'}`;
      return `Content saved to: ${savedPath} (${sizeLabel}). Binary file — your other tools may not be able to read this.`;
    }

    const mode = format || 'markdown';
    const maxChars = getConfig().maxToolOutputChars ?? 20000;

    if (mode === 'raw') {
      return truncateOutput(html, maxChars, `fetch: ${url}`);
    }

    if (mode === 'accessibility-tree') {
      return truncateOutput(buildAccessibilityTree(html), maxChars, `a11y tree: ${url}`);
    }

    const cleaned = html
      .replace(/<script[^>]*>[\s\S]*?<\/script>/gi, '')
      .replace(/<style[^>]*>[\s\S]*?<\/style>/gi, '')
      .replace(/<link[^>]*>/gi, '')
      .replace(/<meta[^>]*>/gi, '')
      .replace(/<!--[\s\S]*?-->/g, '');

    const markdown = stripDataUris(turndown.turndown(cleaned));
    if (!markdown.trim()) {
      return 'No readable content found on the page.';
    }
    return truncateOutput(markdown, maxChars, `fetch: ${url}`);
  } catch (err: any) {
    if (err.name === 'TimeoutError' || err.name === 'AbortError') {
      return `Fetch timed out after 15 seconds for: ${url}`;
    }
    return `Web fetch error: ${err.message}`;
  }
}

export const tools = {
  read: toolRead,
  write: toolWrite,
  editFile: toolEditFile,
  patchFile: toolPatchFile,
  glob: toolGlob,
  grep: toolGrep,
  view_image: toolViewImage,
  shell: toolShell,
  webSearch: toolWebSearch,
  webFetch: toolWebFetch,
  memorySave,
  memoryRead,
  memoryList,
  memoryDelete,
  skillList,
  skillLoad,
  skillSave,
  skillDelete,
};

export const planToolNames = ['plan_create', 'plan_update', 'plan_get', 'plan_remove'];

/** Tools that only make sense when sub-agents are enabled (gated in config/UI). */
export const subAgentToolNames = ['spawn_agent', 'agent_result', 'agent_list', 'agent_kill'];

export const toolDefinitions: Array<{type:string; function:{name:string; description?:string; parameters?:any}}> = [
  {
    type: 'function',
    function: {
      name: 'spawn_agent',
      description: 'Spawn a focused sub-agent to work autonomously on a self-contained task. By default the sub-agent runs in the BACKGROUND: the call returns immediately with an agent id, and you keep working while it runs. Its report is delivered to you automatically when it finishes, or you can collect it with agent_result. Use this for deep, self-contained work (researching a codebase, drafting a document, investigating a bug) or work that would otherwise flood the main context with details. The sub-agent cannot ask the user questions and cannot spawn further sub-agents. Give it everything it needs in the task description, and prefer several narrow tasks over one huge one. Independent spawn_agent calls emitted together in a single response start concurrently. Set wait=true only when you cannot make progress until the report arrives.',
      parameters: {
        type: 'object',
        properties: {
          description: { type: 'string', description: 'Short 3-8 word label shown in the UI (e.g. "Investigate login bug")' },
          task: { type: 'string', description: 'Complete, self-contained instructions for the sub-agent: goal, relevant paths/context, constraints, and what the final report should contain.' },
          wait: { type: 'boolean', description: 'Block this call until the sub-agent finishes and return its report directly. Default false (background).' },
        },
        required: ['description', 'task'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'agent_result',
      description: 'Collect the report of a sub-agent started with spawn_agent. If the agent is still running, pass wait_ms to wait for it (bounded); with wait_ms=0 the call returns its current status immediately. Prefer doing other work and letting reports arrive automatically; use this when you need a specific report now.',
      parameters: {
        type: 'object',
        properties: {
          agentId: { type: 'string', description: 'The agent id returned by spawn_agent (e.g. agent_m2x9_ab12cd).' },
          wait_ms: { type: 'number', description: 'Maximum milliseconds to wait for completion (default 0 = do not wait, max 600000).' },
        },
        required: ['agentId'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'agent_list',
      description: 'List sub-agents for the current session with their status, elapsed time, queue position, and free slot capacity. Use this to see what is still running before spawning more work.',
      parameters: {
        type: 'object',
        properties: {},
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'agent_kill',
      description: 'Cancel a running or queued sub-agent. Use when its task is no longer needed or it is stuck. Its partial work is discarded.',
      parameters: {
        type: 'object',
        properties: {
          agentId: { type: 'string', description: 'The agent id returned by spawn_agent.' },
        },
        required: ['agentId'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'ask_user',
      description: 'Ask the user questions and wait for their answers. This BLOCKS execution until the user responds through a modal dialog in the chat UI. Use this when you need to: 1. Gather user preferences or requirements 2. Clarify ambiguous instructions 3. Get decisions on implementation choices as you work 4. Offer choices about what direction to take. Usage notes: - The user can always type a custom answer, so do not include "Other" or catch-all options - Answers are returned as arrays of the selected option labels - If you recommend a specific option, make it the first option and append "(Recommended)" to its label - Keep each question self-contained and each option label short (1-5 words)',
      parameters: {
        type: 'object',
        properties: {
          questions: {
            type: 'array',
            description: 'Questions to ask (1-4).',
            items: {
              type: 'object',
              properties: {
                question: { type: 'string', description: 'Complete question text.' },
                header: { type: 'string', description: 'Very short label for the question (max 30 chars), shown as a chip above the question.' },
                options: {
                  type: 'array',
                  description: 'Available choices (2-12).',
                  items: {
                    type: 'object',
                    properties: {
                      label: { type: 'string', description: 'Display text (1-5 words, concise).' },
                      description: { type: 'string', description: 'Explanation of the choice.' },
                    },
                    required: ['label'],
                  },
                },
                multiple: { type: 'boolean', description: 'Allow selecting multiple options (default false).' },
              },
              required: ['question', 'options'],
            },
          },
        },
        required: ['questions'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'read',
      description: 'Read the contents of a file or directory listing. Output is truncated to the configured max lines (see environment context). Full output is saved to a temp file for later access.',
      parameters: {
        type: 'object',
        properties: {
          filePath: { type: 'string', description: 'Path to the file or directory' },
          offset: { type: 'number', description: 'Number of lines to skip from the start (0-indexed)' },
          limit: { type: 'number', description: 'Maximum number of lines to read' },
        },
        required: ['filePath', 'offset', 'limit'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'write',
      description: 'Write content to a file',
      parameters: {
        type: 'object',
        properties: {
          filePath: { type: 'string', description: 'Path to the file' },
          content: { type: 'string', description: 'Content to write' },
        },
        required: ['filePath', 'content'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'edit',
      description: 'Performs a targeted string replacement within a file. Searches for a specific substring and replaces its first occurrence with new content. Line endings (LF/CRLF/CR) are normalised automatically on both the file and the search/replace text, so snippets match regardless of the file\'s line-ending style; the file\'s original line endings are preserved on write. Best for simple, non-structural text updates where the exact match is known.',
      parameters: {
        type: 'object',
        properties: {
          filePath: { type: 'string', description: 'Path to the file to edit' },
          oldString: { type: 'string', description: 'The exact text to search for and replace (whitespace-sensitive; line endings are normalised automatically)' },
          newString: { type: 'string', description: 'The replacement text (line endings are normalised automatically)' },
        },
        required: ['filePath', 'oldString', 'newString'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'patch',
      description: 'Applies a unified diff to a target file using surrounding context for accurate location. Accepts one or more hunks; line numbers in the @@ header are optional (a bare @@ works) and file headers (---/+++) may be omitted. Line endings are normalised automatically and the file\'s existing line-ending style is preserved. Reliable for structural changes, multi-line edits, and complex refactoring without a full file rewrite.',
      parameters: {
        type: 'object',
        properties: {
          filePath: { type: 'string', description: 'Path to the file to patch' },
          patch: { type: 'string', description: 'Unified diff content with one or more hunks. Each hunk starts with a @@ line (line numbers optional, e.g. "@@ -3,4 +3,5 @@" or just "@@"). Context lines start with a space, removals with -, additions with +.' },
        },
        required: ['filePath', 'patch'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'glob',
      description: 'Find files matching a glob pattern',
      parameters: {
        type: 'object',
        properties: {
          pattern: { type: 'string', description: 'Glob pattern to match' },
          rootDir: { type: 'string', description: 'Root directory to search in' },
        },
        required: ['pattern'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'grep',
      description: 'Search file contents using regex',
      parameters: {
        type: 'object',
        properties: {
          pattern: { type: 'string', description: 'Regex pattern to search for' },
          rootDir: { type: 'string', description: 'Root directory to search in' },
          include: { type: 'string', description: 'File pattern to include (e.g. "*.ts")' },
        },
        required: ['pattern'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'view_image',
      description: 'Read an image file from disk and return it as a base64-encoded image. The model will receive the image and can analyze it (e.g., describe content, read text, identify objects). Supports common formats: jpg, jpeg, png, gif, webp, bmp, svg, tiff. Relative paths are resolved against the project directory. NOTE: This tool consumes significant context (each image can use 5K–8K tokens and trigger a full prefill). When processing multiple images, consider spawning sub-agents to handle image inspection in parallel — this avoids context overflow and reduces repeated prefill overhead. The main agent should work from the text summaries returned by sub-agents rather than viewing images directly.',
      parameters: {
        type: 'object',
        properties: {
          filePath: { type: 'string', description: 'Path to the image file on disk' },
        },
        required: ['filePath'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'shell',
      description: 'Execute a shell command. Output is truncated to the configured max lines (see environment context). Full output is saved to a temp file for later access. Use cwd to set the working directory (defaults to server CWD).',
      parameters: {
        type: 'object',
        properties: {
          command: { type: 'string', description: 'Command to execute' },
          cwd: { type: 'string', description: 'Working directory' },
        },
        required: ['command'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'browser_navigate',
      description: 'Navigate a live browser to a URL for interactive use (clicks, scrolling, JS). Only use when you need to interact with a page. Do NOT use for simple content retrieval — use web_search instead.',
      parameters: {
        type: 'object',
        properties: {
          url: { type: 'string', description: 'URL to navigate to' },
        },
        required: ['url'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'browser_click',
      description: 'Click an element on the page',
      parameters: {
        type: 'object',
        properties: {
          selector: { type: 'string', description: 'CSS selector of the element to click' },
        },
        required: ['selector'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'browser_fill',
      description: 'Fill a form field on the page',
      parameters: {
        type: 'object',
        properties: {
          selector: { type: 'string', description: 'CSS selector of the input field' },
          value: { type: 'string', description: 'Value to fill' },
        },
        required: ['selector', 'value'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'browser_screenshot',
      description: 'Take a screenshot of the current page',
      parameters: {
        type: 'object',
        properties: {},
        required: [],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'browser_get_content',
      description: 'Get the text content of the current page',
      parameters: {
        type: 'object',
        properties: {},
        required: [],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'browser_get_links',
      description: 'Get all links on the current page',
      parameters: {
        type: 'object',
        properties: {},
        required: [],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'browser_evaluate_js',
      description: 'Execute JavaScript code in the browser page context. Returns the result of the last expression.',
      parameters: {
        type: 'object',
        properties: {
          script: { type: 'string', description: 'JavaScript code to execute in the page' },
        },
        required: ['script'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'browser_xpath',
      description: 'Find DOM elements using XPath selectors. Returns element details including text, attributes, and position.',
      parameters: {
        type: 'object',
        properties: {
          xpath: { type: 'string', description: 'XPath expression to find elements (e.g., "//div[@class=\'content\']")' },
        },
        required: ['xpath'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'browser_scroll',
    description: 'Scroll the page in a direction. Supports: up, down, left, right, top, bottom, uppage, downpage.',
      parameters: {
        type: 'object',
        properties: {
          direction: { type: 'string', description: 'Scroll direction: up, down, left, right, top, bottom, uppage, downpage' },
          amount: { type: 'number', description: 'Pixels to scroll (default: 500 for directional, 200 for up/down)' },
        },
        required: ['direction'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'browser_wait_for',
    description: 'Wait for a condition before proceeding. Supports: selector:css, xpath:expression, networkidle, load, domcontentloaded.',
      parameters: {
        type: 'object',
        properties: {
          condition: { type: 'string', description: 'Condition to wait for: selector:css-selector, xpath:xpath-expression, networkidle, load, domcontentloaded' },
          timeout: { type: 'number', description: 'Timeout in milliseconds (default: 10000)' },
        },
        required: ['condition'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'browser_select',
    description: 'Select an option from a dropdown/select element by value, label, or index.',
      parameters: {
        type: 'object',
        properties: {
          selector: { type: 'string', description: 'CSS selector for the <select> element' },
          value: { type: 'string', description: 'Value of the option to select' },
          label: { type: 'string', description: 'Label text of the option to select' },
          index: { type: 'number', description: 'Index of the option to select (0-based)' },
        },
        required: ['selector'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'browser_get_visible_elements',
    description: 'Get all visible interactive elements with position info (x, y, width, height). Useful for coordinate-based clicking.',
      parameters: {
        type: 'object',
        properties: {},
        required: [],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'browser_get_ax_tree',
    description: 'Get the browser accessibility tree (AXTree) — rich structure with role, name, and state. Best for React/SPA apps.',
      parameters: {
        type: 'object',
        properties: {},
        required: [],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'browser_get_react_tree',
    description: 'Extract the React component tree from the page (if the page uses React). Useful for understanding SPA structure.',
      parameters: {
        type: 'object',
        properties: {},
        required: [],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'browser_hover',
    description: 'Hover over an element by CSS selector. Useful for revealing tooltips, dropdowns, and hover states.',
      parameters: {
        type: 'object',
        properties: {
          selector: { type: 'string', description: 'CSS selector of the element to hover over' },
        },
        required: ['selector'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'browser_click_xpath',
    description: 'Click an element found by XPath selector. Useful for clicking specific elements when CSS selectors are insufficient.',
      parameters: {
        type: 'object',
        properties: {
          xpath: { type: 'string', description: 'XPath expression to find the element to click (e.g., "//a[contains(@href, "/r/crypto/comments/")]")' },
        },
        required: ['xpath'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'browser_extract_content',
    description: 'Extract structured content from a page section. Returns title, author, body, links, and comments in a clean format.',
      parameters: {
        type: 'object',
        properties: {
          selector: { type: 'string', description: 'CSS or XPath selector to extract content from' },
          maxComments: { type: 'number', description: 'Maximum number of comments to extract (default: 50)' },
          includeLinks: { type: 'boolean', description: 'Whether to include links in the extraction (default: true)' },
        },
        required: ['selector'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'browser_get_page_structure',
    description: 'Get a summary of the page structure including title, links, headings, and whether a CAPTCHA is present.',
      parameters: {
        type: 'object',
        properties: {},
        required: [],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'browser_scroll_to',
    description: 'Scroll the browser viewport to a specific element.',
      parameters: {
        type: 'object',
        properties: {
          selector: { type: 'string', description: 'CSS or XPath selector of the element to scroll to' },
        },
        required: ['selector'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'browser_wait_for_selector',
    description: 'Wait for a specific selector to appear on the page.',
      parameters: {
        type: 'object',
        properties: {
          selector: { type: 'string', description: 'CSS or XPath selector to wait for' },
          timeout: { type: 'number', description: 'Timeout in milliseconds (default: 10000)' },
        },
        required: ['selector'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'desktop_screenshot',
      description: 'Take a screenshot of the desktop',
      parameters: {
        type: 'object',
        properties: {},
        required: [],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'desktop_click',
      description: 'Click at screen coordinates',
      parameters: {
        type: 'object',
        properties: {
          x: { type: 'number', description: 'X coordinate' },
          y: { type: 'number', description: 'Y coordinate' },
        },
        required: ['x', 'y'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'desktop_type',
      description: 'Type text on the keyboard',
      parameters: {
        type: 'object',
        properties: {
          text: { type: 'string', description: 'Text to type' },
        },
        required: ['text'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'web_search',
      description: 'DEFAULT web search — always use this first for any online question. Returns titles, URLs, and snippets. Uses Exa search by default (configured in yukiweb config). Do NOT use web_fetch or browser_navigate unless search results are insufficient.',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'The search query' },
          numResults: { type: 'number', description: 'Number of results to return (1-50, default 8)' },
        },
        required: ['query'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'web_fetch',
      description: 'Fetch full content of a URL. Binary files are saved to disk (unreadable by tools). Large text content (over 50KB) is saved to disk as clean markdown — use read on the returned path with offset=0 limit=10 for a preview. Small text content returns inline with automatic truncation.',
      parameters: {
        type: 'object',
        properties: {
          url: { type: 'string', description: 'The URL to fetch' },
          format: { type: 'string', enum: ['markdown', 'raw', 'accessibility-tree'], description: 'Output format: markdown (default), raw HTML, or accessibility tree' },
        },
        required: ['url'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'desktop_move',
      description: 'Move the mouse cursor to screen coordinates without clicking',
      parameters: {
        type: 'object',
        properties: {
          x: { type: 'number', description: 'X coordinate' },
          y: { type: 'number', description: 'Y coordinate' },
        },
        required: ['x', 'y'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'desktop_drag',
      description: 'Click and drag from current position by offset',
      parameters: {
        type: 'object',
        properties: {
          x: { type: 'number', description: 'X offset to drag by' },
          y: { type: 'number', description: 'Y offset to drag by' },
          button: { type: 'string', enum: ['left', 'right', 'middle'], description: 'Mouse button (default left)' },
        },
        required: ['x', 'y'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'desktop_scroll',
      description: 'Scroll the mouse wheel',
      parameters: {
        type: 'object',
        properties: {
          clicks: { type: 'number', description: 'Number of scroll clicks (positive = up, negative = down)' },
        },
        required: ['clicks'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'desktop_keypress',
      description: 'Press a single keyboard key or key combination (e.g. "enter", "escape", "alt+tab", "ctrl+c", "win+d")',
      parameters: {
        type: 'object',
        properties: {
          key: { type: 'string', description: 'Key name or combination with "+" separator (e.g. "enter", "alt+tab", "ctrl+shift+esc")' },
        },
        required: ['key'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'desktop_viewport',
      description: 'Get the screen dimensions (width and height). Use this first before snapshot_region to know the coordinate space.',
      parameters: {
        type: 'object',
        properties: {},
        required: [],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'desktop_snapshot_region',
      description: 'Capture a screenshot of a specific rectangular region of the screen. Use after desktop_viewport to target a specific area. The image is sent back for you to analyze.',
      parameters: {
        type: 'object',
        properties: {
          left: { type: 'number', description: 'X coordinate of the left edge of the region' },
          top: { type: 'number', description: 'Y coordinate of the top edge of the region' },
          width: { type: 'number', description: 'Width of the region in pixels' },
          height: { type: 'number', description: 'Height of the region in pixels' },
        },
        required: ['left', 'top', 'width', 'height'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'memory_save',
      description: 'Save a memory (key-value pair) that persists across sessions. Use this to remember user preferences, facts, or important information.',
      parameters: {
        type: 'object',
        properties: {
          key: { type: 'string', description: 'Memory key name' },
          value: { type: 'string', description: 'Memory value content' },
        },
        required: ['key', 'value'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'memory_read',
      description: 'Read a saved memory by key name.',
      parameters: {
        type: 'object',
        properties: {
          key: { type: 'string', description: 'Memory key to retrieve' },
        },
        required: ['key'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'memory_list',
      description: 'List all saved memory keys.',
      parameters: {
        type: 'object',
        properties: {},
        required: [],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'memory_delete',
      description: 'Delete a saved memory by key name.',
      parameters: {
        type: 'object',
        properties: {
          key: { type: 'string', description: 'Memory key to delete' },
        },
        required: ['key'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'skill_list',
      description: 'List all installed skill names.',
      parameters: {
        type: 'object',
        properties: {},
        required: [],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'skill_load',
      description: 'Load a skill by name and return its full instructions.',
      parameters: {
        type: 'object',
        properties: {
          name: { type: 'string', description: 'Skill name to load' },
        },
        required: ['name'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'skill_save',
      description: 'Create or update a skill with name, description, and instructions.',
      parameters: {
        type: 'object',
        properties: {
          name: { type: 'string', description: 'Skill name' },
          description: { type: 'string', description: 'Brief description of what the skill does' },
          instructions: { type: 'string', description: 'Detailed instructions for executing the skill' },
        },
        required: ['name', 'description', 'instructions'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'skill_delete',
      description: 'Delete a saved skill by name',
      parameters: {
        type: 'object',
        properties: {
          name: { type: 'string', description: 'Skill name to delete' },
        },
        required: ['name'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'plan_create',
      description: 'Create a new plan with a title and list of steps. Use this before starting any multistep task with 3+ sequential steps.',
      parameters: {
        type: 'object',
        properties: {
          title: { type: 'string', description: 'Short title for the plan' },
          steps: { type: 'array', items: { type: 'string' }, description: 'Ordered list of steps to complete' },
        },
        required: ['title', 'steps'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'plan_update',
      description: 'Mark a plan step as completed, in_progress, pending, or cancelled.',
      parameters: {
        type: 'object',
        properties: {
          stepIndex: { type: 'number', description: 'Index of the step to update (0-based)' },
          status: { type: 'string', enum: ['pending', 'in_progress', 'completed', 'cancelled'], description: 'New status for the step' },
        },
        required: ['stepIndex', 'status'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'plan_get',
      description: 'Get the current plan with all steps and their statuses.',
      parameters: {
        type: 'object',
        properties: {},
        required: [],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'plan_remove',
      description: 'Remove the current plan. Use this once all steps are completed or if the plan is no longer needed.',
      parameters: {
        type: 'object',
        properties: {},
        required: [],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'attachment_list',
      description: 'List the files attached to the current user message. Returns index, filename, type, and size for each attachment. Use save_attached_file with the index to save one to disk.',
      parameters: {
        type: 'object',
        properties: {},
        required: [],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'save_attached_file',
      description: 'Save an attached file (a pasted image or a dropped file) from the current user message to the working directory on disk. Provide the attachment index from attachment_list and an optional target filename. Use this to download attached files to the project directory.',
      parameters: {
        type: 'object',
        properties: {
          index: { type: 'number', description: '0-based index of the attachment (see attachment_list)' },
          filename: { type: 'string', description: 'Optional target filename in the working directory (defaults to the original name)' },
        },
        required: ['index'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'ext_browser',
      description: 'Control the user\'s REAL open Chromium browser (Chrome/Edge/Brave) through the installed "Yuki Browser Control" extension — the browser they are actually using and already signed in to. Unlike the headless browser_* tools, this drives their existing tabs. Pass an "action" and its "params". Use action:"screenshot" to SEE the page (needs a vision model). If more than one browser is connected, pick one with "browserId" (discover ids via action:"status" or "listTabs").',
      parameters: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: [
              'status','listTabs','createTab','focusTab','closeTab','getActiveTab',
              'attach','detach','detachAll','navigate','back','forward','reload',
              'screenshot','axScreenshot','setViewport','eval','click','fill','type','key','hover','scroll','scrollTo',
              'axTree','axClick','axSetValue','axType','axPressKey','axSelectText','axSelectOption','axAutoFill','visibleElements',
              'axUploadFiles','axFileChooser',
              'dialogList','handleDialog','waitFor','nameSession',
              'links','text','readPage','html','pageStructure','network','console',
            ],
            description: 'The command to run in the browser.',
          },
          params: {
            type: 'object',
            additionalProperties: true,
            description: 'Parameters for the action. e.g. navigate:{url}; click:{selector | x,y, button?, clickCount?}; fill:{selector,value}; type:{text, selector?}; key:{key,modifiers?}; hover:{selector | x,y | elementIndex}; scroll:{direction: up|down|left|right|top|bottom, dx?, dy?} or scrollTo:{selector} (scroll an element into view); eval:{script}; screenshot:{fullPage?, maxHeight?} (fullPage scrolls + stitches the whole page; the scroll position is restored); links/text/html:{tabId?, limit?, selector?} (html:{selector} also reports which web component the fragment came from); network:{filter?, status?, method?, xhr?, limit?, clear?} lists captured requests each with a numbered handle + id; network:{bodyOf:"<id>"|bodyFor:<n>, maxChars?} reads one response body (the page\u2019s own JSON/API, using its session), network:{har:true} dumps a HAR; console:{limit?}; createTab:{url, active?, color?}; focusTab/closeTab/getActiveTab:{tabId?}; detachAll:{} releases the debugger from every tab this extension attached (clears the \"controlled by automated test software\" banner). AX actions (preferred for React/SPA & contenteditable editors like Confluence): first call axTree:{tabId?, role?, name?, interestingOnly?, maxDepth?, limit?, verbose?} to get a tree where actionable elements carry an "idx=N" index — on a big page narrow it (role:"button", name:"save", interestingOnly:true) or raise limit, because the tree is cut at a line limit and nothing past the cut is indexed; axClick:{elementIndex, button?, clickCount?} — it hit-tests the point first and refuses to click through overlays (pass force:true to click anyway; the error names the covering element); axSetValue:{elementIndex, value} (arrays work on <select multiple>); axSelectOption:{elementIndex, optionIndex|option|value} picks a <select> option and reports what is now selected (option ordinals appear as "option=N" in axTree); axAutoFill:{fields:[{label|selector|name, value}]} fills a whole form in one round trip and reports each field; axType:{text, elementIndex?} (editor-aware trusted typing, Enter/\\n makes a real paragraph break); axPressKey:{key, elementIndex?, modifiers?}; axSelectText:{elementIndex, text, prefix?, suffix?, selectionType?}; axScreenshot:{elementIndex | selector, padding?} (PNG of just that element, any size — tall elements are stitched). Dialogs & waits: alert/confirm/prompt/beforeunload block the page — dialogList:{tabId?} shows open dialogs, handleDialog:{action:"accept"|"dismiss", promptText?, tabId?} resolves one; waitFor:{condition:"element"|"text"|"url"|"networkIdle"|"load"|"dialog", selector?, state?:"visible"|"attached"|"hidden"|"detached", text?, url?, regex?, timeoutMs?, intervalMs?} polls until the condition holds (throws on timeout). Uploads: axUploadFiles:{elementIndex|selector, files:["/abs/path"]} sets <input type=file> (an AX "button Choose File" node IS the input) — CDP fires input/change for you, and a non-multiple input keeps only the first file; for pages whose own button opens a chooser, axFileChooser:{action:"arm"} first, click the button, then action:"list" and action:"answer" with files (or action:"clear" to cancel). Session & viewport: nameSession:{name, color?} names a Chrome tab group so tabs opened afterwards join it (pass active:false to createTab to keep focus on the current tab; name:"" clears); setViewport:{width, height, deviceScaleFactor?, mobile?, reset?} emulates a viewport size; readPage:{selector?, maxChars?} returns the page main content as clean markdown (reading mode) — prefer it over text/html for summarising articles or docs. Selector-based actions (click/fill/type/hover/text/html/scrollTo/axUploadFiles/axAutoFill) pierce open shadow roots, so a CSS selector reaches into web components the same way the AX actions already did; pageStructure reports how many shadow roots / custom elements a page has.',
          },
          browserId: { type: 'string', description: 'Optional. Which connected browser to target when more than one is linked (omit when only one is connected).' },
        },
        required: ['action'],
      },
    },
  },
];

// ── Goal planning — separate tools per action for cleaner agent dispatch ──
toolDefinitions.push(
  {
    type: 'function',
    function: {
      name: 'goal_create',
      description: "Create a new goal with an objective and optional initial task list. Each task has an id, title, and optional verification_contract. Start here when assigning new work — define the overarching objective first, then break it into discrete tasks with clear success criteria.",
      parameters: {
        type: 'object',
        properties: {
          objective: { type: 'string', description: 'The goal\'s objective or description.' },
          tasks: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                id: { type: 'string', description: 'Task identifier (auto-generated if omitted).' },
                title: { type: 'string', description: 'Task title or description.' },
                verification_contract: { type: 'string', description: 'What evidence is needed to verify this task is done.', nullable: true },
              },
              required: ['title'],
            },
            description: 'Optional initial tasks for the goal.',
          },
        },
        required: ['objective'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'goal_get',
      description: "Get the current active goal's status and progress summary for this session. Call early in any workflow to orient yourself, or revisit anytime you need context on what tasks remain, which are in-flight, and overall completion percentage.",
      parameters: { type: 'object', properties: {}, required: [] },
    },
  },
  {
    type: 'function',
    function: {
      name: 'goal_update_task',
      description: "Update a single task within the active goal. Use start when you begin work, complete with evidence once done, skip only with justification, or reopen to revisit previous work. Apply changes granularly as tasks actually finish — avoid batching updates that haven't happened yet.",
      parameters: {
        type: 'object',
        properties: {
          task_id: { type: 'string', description: 'Target task id.' },
          task_action: {
            type: 'string',
            enum: ['start', 'complete', 'skip', 'reopen'],
            description: 'Action for the target task.',
          },
          evidence: { type: 'string', description: 'Completion evidence (for complete).', nullable: true },
          reason: { type: 'string', description: 'Reason (required for skip, optional for others).', nullable: true },
        },
        required: ['task_id', 'task_action'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'goal_set_tasks',
      description: "Replace the entire task tree for an active goal and resets all task statuses to pending. Use when your strategy shifts significantly and a full rebuild is cleaner than individual edits — avoid this for minor adjustments; prefer goal_update_task instead.",
      parameters: {
        type: 'object',
        properties: {
          tasks: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                id: { type: 'string', description: 'Task identifier (auto-generated if omitted).' },
                title: { type: 'string', description: 'Task title or description.' },
                verification_contract: { type: 'string', description: 'What evidence is needed to verify this task is done.', nullable: true },
              },
              required: ['title'],
            },
            description: 'New full list of tasks for the goal.',
          },
        },
        required: ['tasks'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'goal_complete',
      description: "Complete the current active goal and mark all remaining tasks as completed. Use only when the objective is genuinely fulfilled — this should be the final step, not an escape hatch for stuck goals. Provide a summary describing what was accomplished for future reference.",
      parameters: {
        type: 'object',
        properties: {
          summary: { type: 'string', description: 'Optional completion summary appended to the objective.', nullable: true },
        },
        required: [],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'goal_block',
      description: "Block an active goal (requires a reason). A blocked goal cannot proceed until unblocked. Use when an unexpected dependency, blocker, or risk condition makes continuing unsafe — always provide a concrete reason so you can evaluate it later during the resume step.",
      parameters: {
        type: 'object',
        properties: {
          reason: { type: 'string', description: 'Reason for blocking the goal.' },
        },
        required: ['reason'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'goal_pause',
      description: "Pause an active goal (requires a reason) for temporary deferral. Use when another task takes priority but you plan to return — distinct from blocking, which signals a fundamental problem. Always document the pause reason so context survives across tool calls and session gaps.",
      parameters: {
        type: 'object',
        properties: {
          reason: { type: 'string', description: 'Reason for pausing the goal.' },
        },
        required: ['reason'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'goal_resume',
      description: "Resume a paused or blocked goal back to active status. Call after addressing whatever prompted the pause/block — include a reason explaining why you're ready to proceed so your own reasoning trail stays intact for auditing and future sessions.",
      parameters: {
        type: 'object',
        properties: {
          reason: { type: 'string', description: 'Reason for resuming the goal.', nullable: true },
        },
        required: [],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'goal_remove',
      description: "Remove a completed goal's data file and plan entries to clean up workspace clutter. Only call after the goal is fully done — this operation cannot be undone. Use periodically to keep your task list readable, especially when managing multiple goals in long sessions.",
      parameters: { type: 'object', properties: {}, required: [] },
    },
  },
);

export const toolNames = toolDefinitions.map(t => t.function.name);

// Returns the list of builtin tool names (same as toolNames, exported for tools-api.ts)
export function getBuiltinToolNames(): string[] {
  return toolNames;
}
