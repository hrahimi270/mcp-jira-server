import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import { constants } from 'node:fs';
import { mkdir, open, realpath, unlink } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { JiraConfig } from './jira-client.js';

type Args = Record<string, unknown>;
const text = { type: 'string', minLength: 1 };
const integer = { type: 'integer', minimum: 1 };
const key = { ...text, description: 'Jira issue key, e.g. DEMO-1' };
const path = { ...text, description: 'Relative /rest/ path including API version, e.g. /rest/api/2/myself. Supply query separately.' };
const query = { type: 'object', description: 'Query parameters as scalars or arrays of scalars' };
const file = { ...text, description: 'Plain filename inside JIRA_FILE_DIR (default ~/JiraFiles). No paths or hidden files.' };
const definitions = new Map<string, Tool>();
function tool(name: string, description: string, properties: Record<string, object>, required = Object.keys(properties), readOnlyHint = false) {
  definitions.set(name, { name, description, inputSchema: { type: 'object', properties, required, additionalProperties: false },
    annotations: { readOnlyHint, destructiveHint: !readOnlyHint, openWorldHint: true } });
}
tool('jira_add_worklog', 'Record time once. Estimate adjustment defaults to Jira auto.', {
  issueKey: key, timeSpentSeconds: integer, comment: text,
  started: { ...text, description: 'ISO timestamp with timezone. Default now.' },
  adjustEstimate: { enum: ['auto', 'leave'] }
}, ['issueKey', 'timeSpentSeconds']);
tool('jira_get_worklogs', 'Read issue worklogs.', { issueKey: key, query }, ['issueKey'], true);
tool('jira_upload_attachment', 'Upload one file to a Jira issue.', { issueKey: key, fileName: file });
tool('jira_download_attachment', 'Save an attachment by numeric ID without overwriting. Defaults to its original filename.', {
  attachmentId: text, fileName: file
}, ['attachmentId']);
tool('jira_link_issues', 'Link two Jira issues using the exact Jira link type name, e.g. Relates or Blocks.', {
  inwardIssue: key, outwardIssue: key, linkType: text
});
tool('jira_rest_get', 'GET a Jira REST resource. Supports core, Agile, service desk and installed app APIs. Returns JSON or text.', { path, query }, ['path'], true);
tool('jira_rest_write', 'Explicit Jira REST POST, PUT, PATCH or DELETE. Use only for authorized actions. Prefer dedicated tools when available. No automatic retries.', {
  method: { type: 'string', enum: ['POST','PUT','PATCH','DELETE'] }, path, query,
  body: { description: 'Optional JSON payload including arrays for bulk endpoints' }
}, ['method','path']);
export const operations = [...definitions.values()];
const limit = 25 * 1024 * 1024;
function string(v: unknown): string {
  if (typeof v !== 'string' || !v.trim()) throw Error('Expected nonempty string');
  return v;
}
function issue(v: unknown) {
  const value = string(v);
  if (!/^[a-z][a-z0-9_]*-[1-9][0-9]*$/i.test(value)) throw Error('Invalid Jira key');
  return value;
}
function filename(v: unknown) {
  const name = string(v);
  if (name.startsWith('.') || /[\/\\\x00-\x1f\x7f]/.test(name)) throw Error('Unsafe filename');
  return name;
}
async function directory() {
  const dir = process.env.JIRA_FILE_DIR || join(homedir(), 'JiraFiles');
  if (!dir.startsWith('/')) throw Error('JIRA_FILE_DIR must be absolute');
  await mkdir(dir, { recursive: true, mode: 0o700 });
  return realpath(dir);
}
function endpoint(base: string, path: string, params: unknown) {
  if (!/^\/rest\/[a-z0-9_./~-]+$/i.test(path) || path.split('/').some(p => p === '.' || p === '..') || path.includes('//'))
    throw Error('Expected a Jira /rest/ path without URL, escapes or query');
  const url = new URL(base + path);
  if (params !== undefined) {
    if (!params || typeof params !== 'object' || Array.isArray(params)) throw Error('Invalid query');
    for (const [k,v] of Object.entries(params)) {
      for (const item of Array.isArray(v) ? v : [v]) {
        if (!['string','boolean','number'].includes(typeof item)) throw Error('Invalid query value');
        url.searchParams.append(k, String(item));
      }
    }
  }
  return url;
}

export async function operate(config: JiraConfig, name: string, args: Args) {
  const def = definitions.get(name)!;
  if (Object.keys(args).some(k => !Object.hasOwn(def.inputSchema.properties!, k)) ||
      def.inputSchema.required?.some(k => args[k] === undefined)) throw Error('Invalid tool arguments');
  const base = config.baseUrl.replace(/\/+$/, '');
  const root = new URL(base);
  if (root.username || root.password || root.search || root.hash ||
      !['http:', 'https:'].includes(root.protocol)) throw Error('Invalid Jira base URL');
  async function request(url: URL, method: string, body?: unknown, binary = false) {
    const headers = new Headers({ Authorization: 'Bearer ' + config.personalAccessToken,
      Accept: binary ? '*/*' : 'application/json' });
    if (config.userAgent) headers.set('User-Agent', config.userAgent);
    const form = body instanceof FormData;
    if (form) headers.set('X-Atlassian-Token', 'no-check');
    else if (body !== undefined) headers.set('Content-Type', 'application/json');
    const res = await fetch(url, { method, headers, redirect: 'error', signal: AbortSignal.timeout(90000),
      body: form ? body : JSON.stringify(body) });
    if (!res.ok) {
      await res.body?.cancel();
      throw Error('Jira HTTP ' + res.status + ' ' + method + ' ' + url.pathname);
    }
    const parts: Uint8Array[] = [];
    let size = 0;
    const reader = res.body?.getReader();
    while (reader) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > (binary ? limit : 4 * 1024 * 1024)) {
        await reader.cancel();
        throw Error('Response too large. Check server state before retrying.');
      }
      parts.push(value);
    }
    const data = Buffer.concat(parts);
    if (binary) return data;
    if (!data.length) return { status: res.status };
    if (res.headers.get('content-type')?.includes('text/html')) throw Error('Unexpected HTML. Check Jira authentication.');
    const raw = data.toString('utf8');
    return res.headers.get('content-type')?.includes('json') ? JSON.parse(raw) : raw;
  }
  const api = (suffix: string, method = 'GET', body?: unknown, params?: unknown) =>
    request(endpoint(base, '/rest/api/2/' + suffix, params), method, body);
  switch (name) {
    case 'jira_get_worklogs': return api('issue/' + issue(args.issueKey) + '/worklog', 'GET', undefined, args.query);
    case 'jira_add_worklog': {
      const seconds = args.timeSpentSeconds;
      if (typeof seconds !== 'number' || !Number.isSafeInteger(seconds) || seconds < 1) throw Error('Invalid duration');
      const adjustEstimate = args.adjustEstimate ?? 'auto';
      if (!['auto','leave'].includes(string(adjustEstimate))) throw Error('Invalid adjustment');
      const started = args.started === undefined ? new Date().toISOString() : string(args.started);
      if (!/T.*(Z|[+-]\d\d:?\d\d)$/.test(started) || !Number.isFinite(Date.parse(started))) throw Error('Invalid timestamp');
      return api('issue/' + issue(args.issueKey) + '/worklog', 'POST', {
        timeSpentSeconds: seconds, started: new Date(started).toISOString().replace('Z','+0000'),
        comment: args.comment === undefined ? undefined : string(args.comment)
      }, { adjustEstimate });
    }
    case 'jira_link_issues':
      return api('issueLink', 'POST', { type: { name: string(args.linkType) },
        inwardIssue: { key: issue(args.inwardIssue) }, outwardIssue: { key: issue(args.outwardIssue) } });
    case 'jira_upload_attachment': {
      const name = filename(args.fileName);
      const key = issue(args.issueKey);
      const f = await open(join(await directory(), name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const stat = await f.stat();
        if (!stat.isFile() || stat.size > limit || stat.nlink !== 1) throw Error('Expected a regular file up to 25 MiB');
        const form = new FormData();
        const bytes = await f.readFile();
        if (bytes.length !== stat.size) throw Error('File changed during upload');
        form.append('file', new Blob([new Uint8Array(bytes)]), name);
        return api('issue/' + key + '/attachments', 'POST', form);
      } finally { await f.close(); }
    }
    case 'jira_download_attachment': {
      const id = string(args.attachmentId);
      if (!/^[1-9][0-9]*$/.test(id)) throw Error('Invalid attachment ID');
      const metadataUrl = endpoint(base, '/rest/api/2/attachment/' + id, undefined);
      const meta = await request(metadataUrl, 'GET');
      const matchesId = meta.id == null ? meta.self === metadataUrl.href : String(meta.id) === id;
      const url = new URL(meta.content, base + '/');
      const prefix = root.pathname.replace(/\/$/, '') + '/secure/attachment/' + id + '/';
      if (url.origin !== root.origin || !url.pathname.startsWith(prefix) || url.username || url.password ||
          meta.size > limit || !matchesId) throw Error('Unexpected attachment source, ID or size');
      const dest = join(await directory(), filename(args.fileName ?? meta.filename));
      const bytes: Buffer = await request(url, 'GET', undefined, true);
      if (bytes.length !== meta.size) throw Error('Attachment size mismatch');
      const f = await open(dest, 'wx', 0o600);
      try { await f.writeFile(bytes); }
      catch (err) { await unlink(dest); throw err; }
      finally { await f.close(); }
      return { path: dest, size: bytes.length, attachmentId: id };
    }
    case 'jira_rest_get': return request(endpoint(base, string(args.path), args.query), 'GET');
    case 'jira_rest_write': {
      const method = string(args.method);
      if (!['POST','PUT','PATCH','DELETE'].includes(method)) throw Error('Invalid method');
      return request(endpoint(base, string(args.path), args.query), method, args.body);
    }
    default: throw Error('Unknown operation');
  }
}
