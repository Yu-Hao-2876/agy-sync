import { createBundleReadTransport, createBundleWriteTransport } from './bundle.mjs';
import { createFolderTransport, detectCloudFolders } from './folder.mjs';
import { createGitTransport } from './git.mjs';
import { createWebDavTransport, WEBDAV_PRESETS } from './webdav.mjs';

export {
  createBundleReadTransport,
  createBundleWriteTransport,
  createFolderTransport,
  createGitTransport,
  createWebDavTransport,
  detectCloudFolders,
  WEBDAV_PRESETS,
};

/**
 * Create a TransportAdapter from a sync profile.
 *
 * @param {{ type: string, [key: string]: any }} profile
 * @param {{ gitWorkspacesDir?: string, zipBuffer?: Buffer }} [opts]
 * @returns {import('./base.mjs').TransportAdapter}
 */
export function createTransport(profile, opts = {}) {
  const type = String(profile?.type || '').trim();
  switch (type) {
    case 'folder':
      return createFolderTransport(profile);
    case 'webdav':
      return createWebDavTransport(profile);
    case 'git':
      return createGitTransport(profile, opts);
    case 'bundle':
      return opts.zipBuffer ? createBundleReadTransport(opts.zipBuffer) : createBundleWriteTransport();
    default:
      throw new Error(`Unsupported transport type: "${type}"`);
  }
}
