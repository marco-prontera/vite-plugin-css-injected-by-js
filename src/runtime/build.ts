import type { SheetManager } from './sheets.js';
import type { CSSInjectionStrategy, InjectCSSOptions, RemoveCSSOptions } from 'virtual:css-injected-by-js';

type Target = HTMLElement | ShadowRoot;

export interface Payload {
    css: string;
    attributes?: Record<string, string>;
    strict?: boolean;
    inject?: (target: Target, doc: Document) => void;
    source?: HTMLStyleElement;
}

export interface Runtime {
    injectCSS(options?: InjectCSSOptions): void;
    removeCSS(options?: RemoveCSSOptions): void;
    getRawCSS(): string;
    register(payload: Payload): void;
    refresh(payloads: Payload[]): void;
}

// This factory is serialized into the virtual module. All runtime helpers belong inside it.
export function createRuntime(dev: boolean, sheets: SheetManager, scope: { raw?: string }): Runtime {
    let payloads = new Set<Payload>();
    type Handle = Pick<WeakRef<Target>, 'deref'>;
    type Entry = { strategy: CSSInjectionStrategy; handle: Handle; nodes: Map<Payload, HTMLElement[]> };
    const entries = new WeakMap<Target, Entry>();
    const active = new Set<Handle>();
    const collected =
        typeof FinalizationRegistry === 'function'
            ? new FinalizationRegistry<Handle>((handle) => active.delete(handle))
            : undefined;

    function track(target: Target): Entry {
        // Legacy browsers can still clean up deterministically with removeCSS().
        const handle = typeof WeakRef === 'function' ? new WeakRef(target) : { deref: () => target };
        const entry: Entry = { strategy: 'styleTag', handle, nodes: new Map() };
        entries.set(target, entry);
        active.add(handle);
        collected?.register(target, handle, handle);
        return entry;
    }

    function forEachTarget(fn: (target: Target) => void) {
        let failure: unknown;
        for (const handle of active) {
            const target = handle.deref();
            if (!target) {
                active.delete(handle);
                continue;
            }
            try {
                fn(target);
            } catch (error) {
                // A rejected explicit strategy must not starve other live targets of a lazy chunk.
                failure ??= error;
            }
        }
        if (failure) throw failure;
    }

    function append(target: Target, payload: Payload, nodes: HTMLElement[]) {
        const doc = target.ownerDocument;
        if (payload.inject) {
            // Custom injectors can add several styles synchronously. Never observe the whole page.
            const Observer = doc.defaultView?.MutationObserver ?? MutationObserver;
            const existing = new Set(target.children);
            const observer = new Observer(() => {});
            observer.observe(target, { childList: true });
            try {
                payload.inject(target, doc);
            } finally {
                const records = observer.takeRecords();
                observer.disconnect();
                for (const record of records) {
                    for (const node of record.addedNodes) {
                        if (
                            node.nodeType === 1 &&
                            !existing.has(node as Element) &&
                            (node as Element).matches('style,link[rel~="stylesheet" i]')
                        ) {
                            nodes.push(node as HTMLElement);
                        }
                    }
                }
            }
            return;
        }

        const source = payload.source;
        if (source && target === source.parentNode) {
            source.removeAttribute('media');
            nodes.push(source);
            return;
        }
        const style = source ? doc.importNode(source, false) : doc.createElement('style');
        if (source) {
            style.removeAttribute('data-vite-dev-id');
            style.removeAttribute('media');
            if (source.nonce) style.nonce = source.nonce;
        }
        if (payload.strict)
            style.nonce = doc.head.querySelector<HTMLMetaElement>('meta[property=csp-nonce]')?.content ?? '';
        for (const name in payload.attributes) style.setAttribute(name, payload.attributes[name]);
        style.textContent = payload.css;
        nodes.push(target.appendChild(style));
    }

    function detach(target: Target, payload: Payload, nodes: HTMLElement[]) {
        for (const node of nodes) {
            if (node.parentNode !== target) continue;
            if (node === payload.source) node.setAttribute('media', 'not all');
            else node.remove();
        }
    }

    function syncTags(target: Target, entry: Entry) {
        for (const [payload, nodes] of entry.nodes) {
            if (!payloads.has(payload)) {
                detach(target, payload, nodes);
                entry.nodes.delete(payload);
            }
        }
        for (const payload of payloads) {
            const existing = entry.nodes.get(payload);
            if (existing) {
                for (const node of existing) {
                    if (node.parentNode !== target) target.appendChild(node);
                    if (payload.source && node.textContent !== payload.css) node.textContent = payload.css;
                }
                continue;
            }
            const nodes: HTMLElement[] = [];
            try {
                append(target, payload, nodes);
                entry.nodes.set(payload, nodes);
            } catch (error) {
                detach(target, payload, nodes);
                throw error;
            }
        }
    }

    function clearTags(target: Target, entry: Entry) {
        for (const [payload, nodes] of entry.nodes) detach(target, payload, nodes);
        entry.nodes.clear();
    }

    function sync(target: Target, entry: Entry, strategy = entry.strategy) {
        const auto = strategy === 'auto';
        if (strategy !== 'styleTag' && !auto && strategy !== 'adoptedStyleSheets') {
            throw new TypeError('[vite-plugin-css-injected-by-js] Invalid CSS injection strategy: ' + strategy);
        }
        if ((strategy === 'adoptedStyleSheets' || (auto && !dev)) && sheets.adopt(target, payloads, auto)) {
            clearTags(target, entry);
        } else {
            // Complete the replacement before releasing the previous strategy.
            const hadTags = entry.nodes.size > 0;
            try {
                syncTags(target, entry);
                sheets.release(target);
            } catch (error) {
                if (!hadTags) clearTags(target, entry);
                throw error;
            }
        }
        entry.strategy = strategy;
    }

    function injectCSS(options?: InjectCSSOptions) {
        if (typeof document === 'undefined') return;
        const target = options?.target ?? document.head;
        if (!target) return;
        const existing = entries.get(target);
        try {
            sync(target, existing ?? track(target), options?.strategy ?? 'styleTag');
        } catch (error) {
            if (!existing) remove(target);
            throw error;
        }
    }

    function remove(target: Target) {
        const entry = entries.get(target);
        if (!entry) return;
        sheets.release(target);
        clearTags(target, entry);
        entries.delete(target);
        active.delete(entry.handle);
        collected?.unregister(entry.handle);
    }

    function removeCSS(options?: RemoveCSSOptions) {
        if (options?.target) remove(options.target);
        else forEachTarget(remove);
    }

    function refresh(next: Payload[]) {
        payloads = new Set(next);
        forEachTarget((target) => sync(target, entries.get(target)!));
    }

    function register(payload: Payload) {
        payloads.add(payload);
        forEachTarget((target) => sync(target, entries.get(target)!));
    }

    function getRawCSS() {
        return scope.raw ?? '';
    }

    return { injectCSS, removeCSS, getRawCSS, register, refresh };
}
