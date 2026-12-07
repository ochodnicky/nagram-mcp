/**
 * Entrypoint: load the configuration, build the app (app.ts) and listen.
 */

import { join } from 'node:path';
import { createApp, VERSION } from './app.js';
import { SingleUserAuthServer } from './auth/provider.js';
import { loadConfig } from './config.js';
import { NagramClient } from './nagram/client.js';

const config = loadConfig();
const mcpEndpoint = new URL('/mcp', config.publicUrl);

const nagram = new NagramClient({ email: config.nagramEmail, password: config.nagramPassword });
const auth = new SingleUserAuthServer(config.mcpAuthPassword, join(config.stateDir, 'oauth-state.json'), mcpEndpoint);

createApp({ nagram, auth, publicUrl: config.publicUrl }).listen(config.port, () => {
  console.log(`nagram-mcp ${VERSION} listening on :${config.port}`);
  console.log(`MCP endpoint (public): ${mcpEndpoint.href}`);
});
