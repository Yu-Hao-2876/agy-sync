import { assertValidModuleAdapter } from './base.mjs';
import { soulModule } from './soul.mjs';
import { coreRulesModule } from './core-rules.mjs';
import { pluginConfigsModule } from './plugin-configs.mjs';
import { memeCollectionModule } from './meme-collection.mjs';
import { pluginRosterModule, comparePluginRoster } from './plugin-roster.mjs';
import { skillsModule } from './skills.mjs';
import { localPluginsModule } from './local-plugins.mjs';
import { memewikiDbModule } from './memewiki-db.mjs';
import { customRulesModule } from './custom-rules.mjs';
import { conversationsModule } from './conversations.mjs';

export const ALL_MODULES = Object.freeze([
  assertValidModuleAdapter(soulModule),
  assertValidModuleAdapter(coreRulesModule),
  assertValidModuleAdapter(pluginConfigsModule),
  assertValidModuleAdapter(memeCollectionModule),
  assertValidModuleAdapter(pluginRosterModule),
  assertValidModuleAdapter(conversationsModule),
  assertValidModuleAdapter(skillsModule),
  assertValidModuleAdapter(localPluginsModule),
  assertValidModuleAdapter(memewikiDbModule),
  assertValidModuleAdapter(customRulesModule),
]);

const MODULE_BY_ID = new Map(ALL_MODULES.map((m) => [m.id, m]));

/**
 * Look up a module adapter by its id.
 * @param {string} id
 */
export function getModuleById(id) {
  return MODULE_BY_ID.get(String(id || '')) || null;
}

/**
 * Return enabled module adapters in registry order.
 * Falls back to `defaultEnabled` modules when `enabledIds` is null/undefined.
 *
 * @param {string[] | null | undefined} enabledIds
 */
export function getEnabledModules(enabledIds) {
  if (!Array.isArray(enabledIds)) {
    return ALL_MODULES.filter((m) => m.defaultEnabled);
  }
  const enabledSet = new Set(enabledIds.map(String));
  return ALL_MODULES.filter((m) => enabledSet.has(m.id));
}

/**
 * Return UI-safe module descriptors without implementation methods.
 */
export function listModuleDescriptors() {
  return ALL_MODULES.map(({ id, name, description, defaultEnabled, category }) => ({
    id,
    name,
    description,
    defaultEnabled,
    category,
  }));
}

export { comparePluginRoster };
