import assert from 'node:assert/strict';
import test from 'node:test';

// Node 24 can load this TypeScript module directly. Exercise its pinned-document
// checks with a synthetic Chromium peer, without executing anything in a page.
test('extension checks pinned document identity, loading and post-read expiry', async (t) => {
  const source = new URL(
    '../../shared/aevra/apps/extension/src/code-mode-read.ts',
    import.meta.url,
  );
  const { readCodeModeDocument: run } = await import(source.href);
  const url = 'https://news.example.org/article';
  const documentId = 'original';
  let clock = 0;
  let expire = false;
  let loaded = documentId;
  let loading = false;
  type Listener = (id: number, info: { status: string }) => void;
  const updates = new Set<Listener>();
  const chrome = {
    tabs: {
      get: async () => ({ url, status: 'complete' }),
      onUpdated: {
        addListener: (fn: Listener) => updates.add(fn),
        removeListener: (fn: Listener) => updates.delete(fn),
      },
      onRemoved: { addListener: () => {} },
    },
    scripting: {
      executeScript: async ({
        world,
        target,
        func,
      }: {
        world: string;
        target: Record<string, unknown>;
        func: { name: string };
      }) => {
        assert.equal(world, 'ISOLATED');
        assert.deepEqual(
          target,
          target.frameIds ? { tabId: 11, frameIds: [0] } : { tabId: 11, documentIds: [documentId] },
        );
        const read = func.name === 'visibleCodeModeText';
        if (read && expire) clock += 15 * 60_000;
        if (read && loading) for (const fn of updates) fn(11, { status: 'loading' });
        return [{ frameId: 0, documentId: loaded, result: read ? 'bounded fixture' : true }];
      },
    },
  };
  t.mock.method(performance, 'now', () => clock);
  Object.defineProperty(globalThis, 'chrome', { value: chrome, configurable: true });
  t.after(() => {
    Reflect.deleteProperty(globalThis, 'chrome');
  });
  const pin = () => run('code_mode_document', { tabId: '11', url }, () => false);
  const invoke = (op = 'code_mode_read') => run(op, { tabId: '11', url, documentId }, () => false);
  await assert.rejects(invoke());
  assert.deepEqual(await pin(), { documentId });
  assert.deepEqual(await invoke('code_mode_verify'), { documentId });
  assert.deepEqual(await invoke(), { documentId, text: 'bounded fixture' });
  loaded = 'replacement';
  await assert.rejects(invoke());
  await assert.rejects(invoke('code_mode_verify'));
  loaded = documentId;
  loading = true;
  await assert.rejects(invoke());
  loading = false;
  await assert.rejects(invoke());
  await pin();
  expire = true;
  await assert.rejects(invoke());
  assert.equal(updates.size, 1);
});
