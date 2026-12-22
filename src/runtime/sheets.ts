import type { Payload } from './build.js';

type Target = HTMLElement | ShadowRoot;
type Cache = Map<string, { sheet: CSSStyleSheet; users: number }>;
type Adoption = { cache: Cache; owned: Map<string, CSSStyleSheet> };

export interface SheetManager {
    adopt(target: Target, payloads: Set<Payload>, auto: boolean): boolean;
    release(target: Target): void;
}

// Serialized with createRuntime. Only the document that owns a root can construct its sheets.
export function createSheetManager(incompatibleOption?: string): SheetManager {
    const caches = new WeakMap<Document, Cache>();
    const adoptions = new WeakMap<Target, Adoption>();
    const checked = new WeakMap<Payload, string>();

    function drop(cache: Cache, keys: Iterable<string>) {
        for (const css of keys) {
            const record = cache.get(css);
            if (record && --record.users === 0) cache.delete(css);
        }
    }

    // Finalizers must not hold sheets, documents or roots alive. Explicit removal is synchronous.
    const collected =
        typeof FinalizationRegistry === 'function' && typeof WeakRef === 'function'
            ? new FinalizationRegistry<{ cache: WeakRef<Cache>; keys: string[] }>(({ cache, keys }) => {
                  const records = cache.deref();
                  if (records) drop(records, keys);
              })
            : undefined;

    function release(target: Target) {
        const previous = adoptions.get(target);
        if (!previous) return;
        const root = target as ShadowRoot;
        const owned = new Set(previous.owned.values());
        const remaining = root.adoptedStyleSheets.filter((sheet) => !owned.has(sheet));
        if (remaining.length !== root.adoptedStyleSheets.length) root.adoptedStyleSheets = remaining;
        collected?.unregister(target);
        drop(previous.cache, previous.owned.keys());
        adoptions.delete(target);
    }

    function hasImport(css: string) {
        // replaceSync silently drops @import. Skip quoted content and comments, including escaped quotes.
        if (!css.includes('@')) return false;
        const rules = css.replace(/\/\*[\s\S]*?\*\/|"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'/g, '');
        return /@import\b|@[a-z]*\\/i.test(rules);
    }

    function adopt(target: Target, payloads: Set<Payload>, auto: boolean): boolean {
        try {
            const doc = target.ownerDocument;
            const view = doc.defaultView;
            // An adopted host can keep the prototype of its original window.
            if (!view?.ShadowRoot || target.nodeType !== 11 || !('host' in target)) {
                throw new Error('an explicit ShadowRoot target is required');
            }
            if (
                typeof view.CSSStyleSheet !== 'function' ||
                typeof view.CSSStyleSheet.prototype.replaceSync !== 'function' ||
                !Array.isArray(target.adoptedStyleSheets)
            ) {
                throw new Error('the target document lacks constructed stylesheet support');
            }
            if (incompatibleOption) throw new Error('incompatible option ' + incompatibleOption);

            const previous = adoptions.get(target);
            const current = target.adoptedStyleSheets;
            const managed = new Set(previous?.owned.values());
            const foreign = new Set(current.filter((sheet) => !managed.has(sheet)));
            if (auto && foreign.size) return false;

            const texts = new Set<string>();
            for (const payload of payloads) {
                if (payload.inject || payload.strict || payload.attributes) {
                    throw new Error('custom injectors, nonces and style attributes require styleTag');
                }
                if (checked.get(payload) !== payload.css) {
                    if (hasImport(payload.css)) throw new Error('CSS contains an unresolved @import');
                    checked.set(payload, payload.css);
                }
                texts.add(payload.css);
            }

            // Prepare every new sheet first. Never publish partial results on a failed switch.
            const cache: Cache = caches.get(doc) ?? new Map();
            const owned = new Map<string, CSSStyleSheet>();
            for (const css of texts) {
                let sheet = cache.get(css)?.sheet;
                if (!sheet) {
                    sheet = new view.CSSStyleSheet();
                    sheet.replaceSync(css);
                }
                // A consumer may already have adopted a shared sheet independently.
                if (!foreign.has(sheet)) owned.set(css, sheet);
            }

            // Replace managed slots in payload order so HMR cannot move earlier CSS
            // past later rules. Leave foreign sheets in their original relative order.
            const desired = owned.values();
            const next: CSSStyleSheet[] = [];
            for (const sheet of current) {
                if (!managed.has(sheet)) next.push(sheet);
                else {
                    const replacement = desired.next();
                    if (!replacement.done) next.push(replacement.value);
                }
            }
            next.push(...desired);
            if (current.length !== next.length || next.some((sheet, i) => sheet !== current[i])) {
                target.adoptedStyleSheets = next;
            } else if (
                previous?.cache === cache &&
                previous.owned.size === owned.size &&
                [...owned].every(([css, sheet]) => previous.owned.get(css) === sheet)
            ) {
                return true;
            }

            caches.set(doc, cache);
            for (const [css, sheet] of owned) {
                const record = cache.get(css);
                if (record) record.users++;
                else cache.set(css, { sheet, users: 1 });
            }
            if (previous) {
                collected?.unregister(target);
                drop(previous.cache, previous.owned.keys());
            }
            adoptions.set(target, { cache, owned });
            collected?.register(target, { cache: new WeakRef(cache), keys: [...owned.keys()] }, target);
            return true;
        } catch (error) {
            if (auto) return false;
            const reason = error instanceof Error ? error.message : String(error);
            throw new Error('[vite-plugin-css-injected-by-js] adoptedStyleSheets: ' + reason);
        }
    }

    return { adopt, release };
}
