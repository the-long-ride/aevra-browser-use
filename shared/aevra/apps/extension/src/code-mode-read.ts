// Standalone Aevra Browser's optional, document-bound Code Mode. The caller
// supplies no JavaScript, selectors, markup, or destination.
type Command = 'code_mode_document' | 'code_mode_read' | 'code_mode_verify';
const pinned = new Map<number, { documentId: string; url: string; expiresAt: number }>();
let listening = false;

function trackPinnedDocuments(): void {
  if (listening) return;
  listening = true;
  chrome.tabs.onUpdated.addListener((tabId, change) => {
    if (change.url !== undefined || change.status === 'loading') pinned.delete(tabId);
  });
  chrome.tabs.onRemoved.addListener((tabId) => pinned.delete(tabId));
}

function unavailable(): Error {
  return Object.assign(new Error('Code Mode document unavailable'), {
    code: 'BROWSER_ORIGIN_BLOCKED',
  });
}

// Chrome serializes function source into the isolated world. Keep these
// functions self-contained and query only the outer document.
function documentMatches(expectedUrl: string): boolean {
  return (
    location.href === expectedUrl &&
    document.readyState === 'complete' &&
    !document.querySelector('input[type="password"], input[autocomplete="one-time-code"]')
  );
}

export function visibleCodeModeText(expectedUrl: string): string | null {
  if (
    location.href !== expectedUrl ||
    document.readyState !== 'complete' ||
    document.querySelector('input[type="password"], input[autocomplete="one-time-code"]')
  )
    return null;
  const root = document.body;
  if (!root) return null;
  const limit = 2000;
  const excluded =
    'script,style,noscript,template,iframe,frame,embed,object,svg,canvas,' +
    'form,input,textarea,select,option,button,datalist,[contenteditable],[hidden],[aria-hidden="true"],[inert]';
  const excludedElement = (element: Element) => {
    if (element.matches(excluded)) return true;
    const style = getComputedStyle(element);
    return (
      style.display === 'none' ||
      style.visibility !== 'visible' ||
      style.opacity === '0' ||
      style.contentVisibility === 'hidden' ||
      style.clip !== 'auto' ||
      style.clipPath !== 'none'
    );
  };
  for (let parent: Element | null = root; parent; parent = parent.parentElement) {
    if (excludedElement(parent)) return null;
  }
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT);
  const range = document.createRange();
  const started = performance.now();
  let result = '';
  let visits = 0;
  let node = walker.nextNode();
  while (node && visits++ < 4000 && result.length < limit && performance.now() - started < 50) {
    if (node.nodeType === Node.ELEMENT_NODE && excludedElement(node as Element)) {
      while (node) {
        const sibling = walker.nextSibling();
        if (sibling) {
          node = sibling;
          break;
        }
        const parent = walker.parentNode();
        node = parent && parent !== root ? parent : null;
      }
    } else {
      if (node.nodeType === Node.TEXT_NODE && node.nodeValue) {
        const remaining = limit - result.length - Number(result !== '');
        const raw = node.nodeValue.slice(0, remaining + 1);
        let sample = raw.slice(0, remaining);
        // Do not send a chopped token that would escape downstream secret-pattern redaction.
        if (raw.length > remaining && /\S/.test(raw.at(-1)!)) sample = sample.replace(/\S+$/, '');
        if (sample.trim()) {
          range.setStart(node, 0);
          range.setEnd(node, sample.length);
          if (
            Array.from(range.getClientRects()).some((rect) => rect.width > 0 && rect.height > 0)
          ) {
            const text = sample.replace(/\s+/g, ' ').trim();
            if (text) result += (result ? ' ' : '') + text;
          }
        }
      }
      node = walker.nextNode();
    }
  }
  return result;
}

export async function readCodeModeDocument(
  op: Command,
  params: Record<string, unknown>,
  isCancelled: () => boolean,
): Promise<{ documentId: string; text?: string }> {
  const { tabId, url, documentId } = params;
  if (
    typeof tabId !== 'string' ||
    !/^[1-9][0-9]{0,9}$/.test(tabId) ||
    Number(tabId) > 2147483647 ||
    typeof url !== 'string' ||
    !url.startsWith('https://') ||
    (op !== 'code_mode_document' &&
      (typeof documentId !== 'string' || !/^[a-zA-Z0-9-]{1,128}$/.test(documentId)))
  )
    throw unavailable();
  const id = Number(tabId);
  trackPinnedDocuments();
  let changed = false;
  const onTabUpdated = (updated: number, change: { url?: string; status?: string }) => {
    if (updated === id && (change.url !== undefined || change.status === 'loading')) changed = true;
  };
  const check = async () => {
    const tab = await chrome.tabs.get(id);
    if (changed || isCancelled() || tab.url !== url || tab.pendingUrl || tab.status !== 'complete')
      throw unavailable();
  };
  chrome.tabs.onUpdated.addListener(onTabUpdated);
  try {
    await check();
    if (op === 'code_mode_document') {
      const [frame] = await chrome.scripting.executeScript({
        target: { tabId: id, frameIds: [0] },
        world: 'ISOLATED',
        func: documentMatches,
        args: [url],
      });
      await check();
      if (frame?.frameId !== 0 || frame.result !== true || !frame.documentId) throw unavailable();
      for (const [staleId, entry] of pinned) {
        if (performance.now() >= entry.expiresAt) pinned.delete(staleId);
      }
      if (pinned.size >= 32 && !pinned.has(id)) throw unavailable();
      pinned.set(id, {
        documentId: frame.documentId,
        url,
        expiresAt: performance.now() + 15 * 60_000,
      });
      return { documentId: frame.documentId };
    }
    const entry = pinned.get(id);
    if (
      !entry ||
      performance.now() >= entry.expiresAt ||
      documentId !== entry.documentId ||
      url !== entry.url
    )
      throw unavailable();
    if (op === 'code_mode_verify') {
      const [frame] = await chrome.scripting.executeScript({
        target: { tabId: id, documentIds: [entry.documentId] },
        world: 'ISOLATED',
        func: documentMatches,
        args: [url],
      });
      await check();
      if (
        pinned.get(id) !== entry ||
        entry.expiresAt <= performance.now() ||
        frame?.frameId !== 0 ||
        frame?.documentId !== entry.documentId ||
        frame.result !== true
      )
        throw unavailable();
      return { documentId: entry.documentId };
    }
    const [frame] = await chrome.scripting.executeScript({
      target: { tabId: id, documentIds: [entry.documentId] },
      world: 'ISOLATED',
      func: visibleCodeModeText,
      args: [url],
    });
    await check();
    if (
      pinned.get(id) !== entry ||
      entry.expiresAt <= performance.now() ||
      frame?.frameId !== 0 ||
      frame.documentId !== entry.documentId ||
      typeof frame.result !== 'string'
    )
      throw unavailable();
    return { documentId: entry.documentId, text: frame.result };
  } catch {
    throw unavailable();
  } finally {
    chrome.tabs.onUpdated.removeListener(onTabUpdated);
  }
}
