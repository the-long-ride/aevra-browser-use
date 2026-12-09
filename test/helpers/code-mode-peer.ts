import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { request } from 'node:http';
import type { TestContext } from 'node:test';
import type { LockInfo } from '../../src/daemon/lock.js';
import { encodeFrame, readFrames } from '../../vendor/aevra/packages/browser/src/ws-server.js';

export interface PeerCommand {
  id: string;
  op: string;
  params: { tabId?: string; url?: string; documentId?: string };
}

export const profileId = '3f2b8c1e-7a4d-4e6f-9b0a-1c2d3e4f5a6b';
export const extensionId = 'abcdefghijklmnopabcdefghijklmnop';

export async function pairCodeModePeer(
  t: TestContext,
  info: LockInfo,
  onCommand: (command: PeerCommand) => unknown,
): Promise<void> {
  const bearer = { authorization: `Bearer ${info.mcpToken}` };
  const pairCode = await fetch(`http://127.0.0.1:${info.ports.mcp}/pairing-code`, {
    method: 'POST',
    headers: bearer,
  });
  const { code } = (await pairCode.json()) as { code: string };
  const paired = await fetch(`http://127.0.0.1:${info.ports.pair}/api/browser/pair`, {
    method: 'POST',
    body: JSON.stringify({ code, extensionId, profileId, profileName: 'Synthetic tests' }),
  });
  assert.equal(paired.status, 200);
  const { token } = (await paired.json()) as { token: string };
  await new Promise<void>((resolve, reject) => {
    const req = request({
      hostname: '127.0.0.1',
      port: info.ports.ws,
      headers: {
        origin: `chrome-extension://${extensionId}`,
        connection: 'Upgrade',
        upgrade: 'websocket',
        'sec-websocket-version': '13',
        'sec-websocket-key': randomBytes(16).toString('base64'),
      },
    });
    req.on('error', reject);
    req.on('response', (response) => reject(new Error(`Upgrade failed: ${response.statusCode}`)));
    req.on('upgrade', (_response, socket, head) => {
      t.after(() => socket.destroy());
      let buffer: Buffer = head;
      socket.on('error', reject);
      socket.on('close', () => reject(new Error('Extension peer closed before authentication')));
      socket.on('data', (chunk: Buffer) => {
        try {
          const { frames, rest } = readFrames(Buffer.concat([buffer, chunk]));
          buffer = rest;
          for (const frame of frames) {
            if (frame.opcode !== 1) continue;
            const message = JSON.parse(frame.text);
            if (message.type === 'auth_ok') resolve();
            if (message.type === 'auth_error')
              reject(new Error('Synthetic peer authentication failed'));
            if (message.type === 'cmd') {
              const payload = onCommand(message as PeerCommand);
              if (payload !== undefined)
                socket.write(
                  encodeFrame(JSON.stringify({ type: 'result', id: message.id, payload }), true),
                );
            }
          }
        } catch (error) {
          reject(error);
        }
      });
      socket.write(encodeFrame(JSON.stringify({ type: 'auth', token, profileId }), true));
    });
    req.end();
  });
}
