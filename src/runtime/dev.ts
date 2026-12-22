import type { Payload, Runtime } from './build.js';

// Leave Vite's own nodes in place so its HMR client can update and prune them.
export function watchStyles(runtime: Runtime): () => void {
    if (typeof document === 'undefined') return () => {};
    const sources = new Map<HTMLStyleElement, Payload>();
    function scan() {
        const styles = document.querySelectorAll<HTMLStyleElement>('style[data-vite-dev-id]');
        let changed = false;
        const next: Payload[] = [];
        for (const source of styles) {
            const css = source.textContent ?? '';
            let payload = sources.get(source);
            if (!payload) {
                source.setAttribute('media', 'not all');
                payload = { source, css };
                sources.set(source, payload);
                changed = true;
            } else if (css !== payload.css) {
                payload.css = css;
                changed = true;
            }
            next.push(payload);
        }
        for (const source of sources.keys()) {
            if (!source.isConnected || !source.hasAttribute('data-vite-dev-id')) {
                sources.delete(source);
                changed = true;
            }
        }
        if (changed) runtime.refresh(next);
    }
    const observer = new MutationObserver(scan);
    observer.observe(document.head, { childList: true, subtree: true, characterData: true });
    scan();
    return () => {
        observer.disconnect();
        runtime.removeCSS();
        sources.clear();
    };
}
