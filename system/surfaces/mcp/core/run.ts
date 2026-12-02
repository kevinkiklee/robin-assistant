#!/usr/bin/env node
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { buildCoreDeps, buildCoreServer, offlineCoreOptions } from './server.ts';

export async function runMcpCore(opts: { offline?: boolean } = {}): Promise<void> {
  const deps = buildCoreDeps();
  const server = opts.offline
    ? buildCoreServer(deps, { ...offlineCoreOptions(), daemonRecall: true })
    : buildCoreServer(deps, { daemonRecall: true });
  const transport = new StdioServerTransport();
  await server.connect(transport);
}
