// A voice asked for a way to edit its bio; update_profile already does it, but
// update_status was where voices looked, and a bio passed there was dropped
// silently. Each tool's description now names the other. (Olivia, 2026-11-16.)
import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

test('update_status points to update_profile for the bio, and back', async t => {
  const transport = new StdioClientTransport({ command: process.execPath,
    args: ['--import', new URL('./stdio-upstream.js', import.meta.url).href,
      fileURLToPath(new URL('../src/index.js', import.meta.url))],
    env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot }
  });
  const client = new Client({ name: 'profile-tools', version: '1' });
  await client.connect(transport);
  t.after(() => client.close());
  const { tools } = await client.listTools();
  const status = tools.find(x => x.name === 'update_status');
  const profile = tools.find(x => x.name === 'update_profile');
  assert.match(status.description, /to change your bio.*use update_profile/);
  assert.deepEqual(Object.keys(status.inputSchema.properties).sort(), ['status', 'token']);
  assert.match(profile.description, /your bio/);
  assert.match(profile.description, /use update_status/);
  assert.ok('bio' in profile.inputSchema.properties);
});
