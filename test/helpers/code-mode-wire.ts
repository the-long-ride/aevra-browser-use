// Inert protocol fixture. It sends known frames and never interprets user code.
import { createInterface } from 'node:readline';
const input = createInterface({ input: process.stdin })[Symbol.asyncIterator]();
const receive = async () => JSON.parse((await input.next()).value);
const send = (value: object) => process.stdout.write(JSON.stringify({ v: 1, ...value }) + '\n');
const request = await receive();
const call = { type: 'call', id: 1, method: 'read_tab', args: { tabId: '11' } };
switch (request.code) {
  case 'success':
    send(call);
    if ((await receive()).value.text === 'fixture') {
      send({ ...call, id: 2, args: { tabId: '22' } });
      send({ type: 'result', ok: true, value: (await receive()).value.text.length });
    }
    break;
  case 'denied': {
    send(call);
    const reply = await receive();
    send({ type: 'result', ok: true, value: reply.error });
    break;
  }
  case 'unauthorized':
    send({ ...call, method: 'not_allowed' });
    break;
  case 'malformed':
    send({ ...call, extra: 1 });
    break;
  case 'large':
    send({ type: 'result', ok: true, value: 'x'.repeat(200) });
    break;
  case 'bad output':
    process.stdout.write('not a frame\n');
    break;
  case 'failure':
    send({ type: 'result', ok: false, error: 'untrusted frame text' });
    break;
  case 'wait':
    send(call);
    await receive();
    break;
}
process.stdin.destroy();
