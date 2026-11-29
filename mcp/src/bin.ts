#!/usr/bin/env node
import { StdioServerTransport, serveStdio } from '@modelcontextprotocol/server/stdio';
import { serverFactory } from './server.js';

if (!process.env.KELN_API_KEY) {
  // The one setting the server needs, and the client's MCP config is where a user sets it.
  console.error('keln-mcp: set KELN_API_KEY to your Keln API key.');
  process.exitCode = 1;
} else {
  try {
    const servers = serverFactory();
    // Lifts the library's 10 MiB default on a message's size.
    const transport = new StdioServerTransport(undefined, undefined, { maxBufferSize: Number.POSITIVE_INFINITY });
    // serveStdio speaks the 2026-07-28 protocol and the earlier ones.
    serveStdio(servers, { transport });
  } catch (error) {
    console.error(`keln-mcp: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}
