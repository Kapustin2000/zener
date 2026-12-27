// Persisted dashboard config (group mode). Path is injected; absence/corruption falls back to the default.
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { homedir } from 'node:os';
import { DEFAULT_GROUP_MODE, isGroupMode, type GroupMode } from './tab-groups.ts';

export interface DashboardConfig { readonly groupMode: GroupMode }
export const defaultDashboardConfigPath = (): string => join(homedir(), '.zener', 'dashboard-config.json');

export function loadDashboardConfig(path: string = defaultDashboardConfigPath()): DashboardConfig {
  try {
    const raw = JSON.parse(readFileSync(path, 'utf8')) as { groupMode?: unknown };
    return { groupMode: isGroupMode(raw.groupMode) ? raw.groupMode : DEFAULT_GROUP_MODE };
  } catch { return { groupMode: DEFAULT_GROUP_MODE }; }
}
export function saveDashboardConfig(config: DashboardConfig, path: string = defaultDashboardConfigPath()): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify({ groupMode: config.groupMode }, null, 2)}\n`);
}
