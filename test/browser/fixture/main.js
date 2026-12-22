import './base.css';
import { injectCSS, removeCSS } from 'virtual:css-injected-by-js';

window.css = { injectCSS, removeCSS, loadChunk: () => import('./lazy.js') };

customElements.define(
    'css-widget',
    class extends HTMLElement {
        constructor() {
            super();
            this.attachShadow({ mode: 'open' }).innerHTML = '<div class="sample">Widget</div>';
        }

        connectedCallback() {
            injectCSS({ target: this.shadowRoot, strategy: this.getAttribute('strategy') ?? undefined });
        }

        disconnectedCallback() {
            removeCSS({ target: this.shadowRoot });
        }
    }
);
