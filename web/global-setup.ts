import type { FullConfig } from '@playwright/test';
import { refuseUnsafeRealNetwork } from './tests/real-network';

// Before any test, setup project included: a player that is not run-web.sh's
// must be asked for and must send MultiSync nowhere (tests/real-network.ts).
export default async function globalSetup(config: FullConfig) {
  const baseURL = String(config.projects[0]?.use?.baseURL ?? process.env.PLAYWRIGHT_BASE_URL ?? 'http://127.0.0.1:8080');
  await refuseUnsafeRealNetwork(baseURL.replace(/\/$/, ''));
}
