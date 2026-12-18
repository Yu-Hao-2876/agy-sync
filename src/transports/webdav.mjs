import { normalizeRelPath } from '../core/paths.mjs';
import { validateManifest } from './base.mjs';

const REQUEST_TIMEOUT_MS = 30_000;

export const WEBDAV_PRESETS = Object.freeze([
  {
    id: 'nutstore',
    name: '坚果云 (Nutstore)',
    defaultEndpoint: 'https://dav.jianguoyun.com/dav',
    defaultRemotePath: '/agy-sync',
    hint: '请在坚果云网页端“安全选项 -> 第三方应用管理”生成专用应用密码，切勿使用账号登录密码。',
  },
  {
    id: 'alist',
    name: 'Alist / OpenList',
    defaultEndpoint: 'http://127.0.0.1:5244/dav',
    defaultRemotePath: '/agy-sync',
    hint: '填写 Alist / OpenList 的 /dav 入口地址，并使用具有读写权限的账号与密码。',
  },
  {
    id: 'nextcloud',
    name: 'Nextcloud',
    defaultEndpoint: 'https://your-nextcloud.example.com/remote.php/dav/files/USERNAME',
    defaultRemotePath: '/agy-sync',
    hint: '请在 Nextcloud 个人安全设置中生成专用应用密码，并将 USERNAME 替换为实际用户名。',
  },
  {
    id: 'nas',
    name: 'NAS WebDAV (群晖 / 飞牛 / 威联通)',
    defaultEndpoint: 'https://your-nas-host:5006',
    defaultRemotePath: '/agy-sync',
    hint: '请在 NAS 中启用 WebDAV Server 服务，建议使用 HTTPS 端口与独立同步账号。',
  },
  {
    id: 'custom',
    name: '自定义 WebDAV',
    defaultEndpoint: '',
    defaultRemotePath: '/agy-sync',
    hint: '兼容标准 RFC 4918 WebDAV 服务（支持 PROPFIND / MKCOL / GET / PUT / DELETE）。',
  },
]);

function splitPathSegments(rawPath) {
  return String(rawPath || '')
    .replace(/\\/g, '/')
    .split('/')
    .map((s) => s.trim())
    .filter((s) => s && s !== '.');
}

function formatStatusError(method, status, statusText = '') {
  switch (status) {
    case 401:
      return `WebDAV authentication failed (401): check username and password/app-token`;
    case 403:
      return `WebDAV access forbidden (403): insufficient permissions for remote path`;
    case 404:
      return `WebDAV resource not found (404): verify endpoint URL and remote path`;
    case 423:
      return `WebDAV resource locked (423): target is locked by another client or server`;
    case 507:
      return `WebDAV insufficient storage (507): remote storage quota exceeded`;
    default: {
      const suffix = statusText ? ` ${statusText}` : '';
      return `WebDAV ${method} failed with HTTP ${status}${suffix}`;
    }
  }
}

function sanitizeErrorMessage(err, secrets = []) {
  let msg = err instanceof Error ? err.message : String(err || 'Unknown WebDAV error');
  // Strip any accidental user:pass@ in URLs
  msg = msg.replace(/(https?:\/\/)([^/\s@]+):([^/\s@]+)@/gi, '$1***:***@');
  // Strip Basic auth header fragments if ever echoed
  msg = msg.replace(/Basic\s+[A-Za-z0-9+/=]+/gi, 'Basic ***');
  for (const secret of secrets) {
    if (secret && secret.length >= 2) {
      msg = msg.split(secret).join('***');
    }
  }
  return msg;
}

function parseSanitizedEndpoint(rawEndpoint) {
  const trimmed = String(rawEndpoint || '').trim().replace(/\/+$/, '');
  if (!trimmed) {
    throw new Error('WebDAV endpoint URL is required');
  }
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('Invalid WebDAV endpoint URL');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Unsupported WebDAV protocol: ${parsed.protocol}`);
  }
  // Never embed credentials inside the request URL
  parsed.username = '';
  parsed.password = '';
  parsed.search = '';
  parsed.hash = '';
  const basePath = parsed.pathname.replace(/\/+$/, '');
  return {
    origin: parsed.origin,
    basePath,
    baseUrl: `${parsed.origin}${basePath}`,
  };
}

const PROPFIND_BODY =
  '<?xml version="1.0" encoding="utf-8"?>' +
  '<D:propfind xmlns:D="DAV:"><D:prop><D:resourcetype/></D:prop></D:propfind>';

/**
 * Create a WebDAV transport adapter built on native Node `fetch`.
 *
 * @param {{ config?: { endpoint?: string, remotePath?: string, username?: string }, credentials?: { password?: string, token?: string } }} profile
 * @returns {import('./base.mjs').TransportAdapter}
 */
export function createWebDavTransport(profile) {
  const rawEndpoint = String(profile?.config?.endpoint || '').trim();
  const remoteSegments = splitPathSegments(profile?.config?.remotePath || '/agy-sync');
  for (const seg of remoteSegments) {
    if (seg === '..' || seg.includes('\0')) {
      throw new Error(`Unsafe WebDAV remotePath segment: "${seg}"`);
    }
  }

  const username = String(profile?.config?.username || '').trim();
  const password = String(profile?.credentials?.password || profile?.credentials?.token || '');
  const secrets = [password].filter(Boolean);

  const authHeader =
    username || password
      ? `Basic ${Buffer.from(`${username}:${password}`, 'utf8').toString('base64')}`
      : '';

  const createdDirs = new Set();

  function getEndpointInfo() {
    return parseSanitizedEndpoint(rawEndpoint);
  }

  function buildUrl(segments) {
    const { baseUrl } = getEndpointInfo();
    if (!segments || segments.length === 0) return baseUrl || `${getEndpointInfo().origin}/`;
    const encoded = segments.map((seg) => encodeURIComponent(seg)).join('/');
    return `${baseUrl}/${encoded}`;
  }

  async function davFetch(url, options = {}) {
    const headers = new Headers(options.headers || {});
    if (authHeader) {
      headers.set('Authorization', authHeader);
    }
    try {
      return await fetch(url, {
        ...options,
        headers,
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch (err) {
      throw new Error(sanitizeErrorMessage(err, secrets));
    }
  }

  async function ensureDirRecursive(segments) {
    const acc = [];
    for (const seg of segments) {
      acc.push(seg);
      const key = acc.join('/');
      if (createdDirs.has(key)) continue;

      const dirUrl = buildUrl(acc);
      const res = await davFetch(dirUrl, { method: 'MKCOL' });
      // 200/201/204 = created/ok, 405/409 = already exists or parent check handled by iteration
      if (res.ok || res.status === 405 || res.status === 409) {
        createdDirs.add(key);
        continue;
      }
      throw new Error(formatStatusError('MKCOL', res.status, res.statusText));
    }
  }

  async function readManifestInternal() {
    const url = buildUrl([...remoteSegments, 'manifest.json']);
    const res = await davFetch(url, { method: 'GET' });
    if (res.status === 404) return null;
    if (!res.ok) {
      throw new Error(formatStatusError('GET', res.status, res.statusText));
    }
    const text = await res.text();
    if (!text.trim()) return null;
    try {
      return validateManifest(JSON.parse(text));
    } catch {
      return null;
    }
  }

  return {
    type: 'webdav',

    async testConnection() {
      const started = Date.now();
      try {
        const { baseUrl } = getEndpointInfo();
        const remoteRootUrl = buildUrl(remoteSegments);

        let res = await davFetch(remoteRootUrl, {
          method: 'PROPFIND',
          headers: {
            Depth: '0',
            'Content-Type': 'application/xml; charset=utf-8',
          },
          body: PROPFIND_BODY,
        });

        // If the remotePath folder hasn't been created yet, verify connectivity/auth on base endpoint
        if (res.status === 404 && remoteSegments.length > 0) {
          const baseRes = await davFetch(baseUrl, {
            method: 'PROPFIND',
            headers: {
              Depth: '0',
              'Content-Type': 'application/xml; charset=utf-8',
            },
            body: PROPFIND_BODY,
          });
          if (baseRes.ok) {
            return {
              ok: true,
              message: 'WebDAV reachable (remote sync folder will be created on first sync)',
              latencyMs: Date.now() - started,
              hasManifest: false,
              remoteFileCount: 0,
            };
          }
          res = baseRes;
        }

        if (!res.ok) {
          return {
            ok: false,
            message: formatStatusError('PROPFIND', res.status, res.statusText),
            latencyMs: Date.now() - started,
          };
        }

        const manifest = await readManifestInternal();
        const hasManifest = Boolean(manifest);
        const remoteFileCount = manifest ? Object.keys(manifest.files).length : 0;

        return {
          ok: true,
          message: hasManifest
            ? `WebDAV connected (${remoteFileCount} synced files in manifest)`
            : 'WebDAV connected (empty sync folder, ready for initial sync)',
          latencyMs: Date.now() - started,
          hasManifest,
          remoteFileCount,
        };
      } catch (err) {
        return {
          ok: false,
          message: sanitizeErrorMessage(err, secrets),
          latencyMs: Date.now() - started,
        };
      }
    },

    async readManifest() {
      return readManifestInternal();
    },

    async readPayloadFile(logicalPath) {
      const safeRel = normalizeRelPath(logicalPath);
      const url = buildUrl([...remoteSegments, 'payload', ...safeRel.split('/')]);
      const res = await davFetch(url, { method: 'GET' });
      if (res.status === 404) return null;
      if (!res.ok) {
        throw new Error(formatStatusError('GET', res.status, res.statusText));
      }
      return Buffer.from(await res.arrayBuffer());
    },

    async writePayloadFile(logicalPath, content) {
      const safeRel = normalizeRelPath(logicalPath);
      const fileSegs = safeRel.split('/');
      const parentDirSegs = [...remoteSegments, 'payload', ...fileSegs.slice(0, -1)];
      const fileUrl = buildUrl([...remoteSegments, 'payload', ...fileSegs]);
      const body = Buffer.isBuffer(content) ? content : Buffer.from(String(content ?? ''), 'utf8');

      await ensureDirRecursive(parentDirSegs);
      let res = await davFetch(fileUrl, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/octet-stream' },
        body,
      });

      // Retry once if cached directory structure was removed externally
      if (res.status === 404 || res.status === 409) {
        createdDirs.clear();
        await ensureDirRecursive(parentDirSegs);
        res = await davFetch(fileUrl, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/octet-stream' },
          body,
        });
      }

      if (!res.ok) {
        throw new Error(formatStatusError('PUT', res.status, res.statusText));
      }
    },

    async deletePayloadFile(logicalPath) {
      const safeRel = normalizeRelPath(logicalPath);
      const fileUrl = buildUrl([...remoteSegments, 'payload', ...safeRel.split('/')]);
      const res = await davFetch(fileUrl, { method: 'DELETE' });
      if (res.status === 404) return;
      if (!res.ok) {
        throw new Error(formatStatusError('DELETE', res.status, res.statusText));
      }
    },

    async writeManifest(manifest) {
      await ensureDirRecursive(remoteSegments);
      const url = buildUrl([...remoteSegments, 'manifest.json']);
      const body = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
      const res = await davFetch(url, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json; charset=utf-8' },
        body,
      });
      if (!res.ok) {
        throw new Error(formatStatusError('PUT', res.status, res.statusText));
      }
    },
  };
}
