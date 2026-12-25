import { baseUrl, loadConfig } from './config.js';
import { Store } from './db.js';
import { createServer } from './http.js';
import { Hub } from './hub.js';

/** Start a hub. Used by `agentroom serve` and by the tests. */
export async function startHub(overrides = {}) {
  const config = loadConfig(overrides);
  const store = new Store(config.dbFile);
  const hub = new Hub(store, config);
  const server = createServer(hub, config);
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(config.port, config.host, resolve);
  });
  config.port = server.address().port; // the real port when 0 was asked for
  return {
    config, store, hub, server,
    url: baseUrl(config),
    async close() {
      hub.shutdown();
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
      store.close();
    },
  };
}
