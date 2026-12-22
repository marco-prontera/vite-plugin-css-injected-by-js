declare module 'virtual:css-injected-by-js' {
    export interface InjectCSSOptions {
        /** The target for bundled styles. Defaults to document.head. */
        target?: HTMLElement | ShadowRoot;
    }

    export interface RemoveCSSOptions {
        /** Restrict removal to this target. Omit to clean up every active target. */
        target?: HTMLElement | ShadowRoot;
    }

    export function injectCSS(options?: InjectCSSOptions): void;
    export function removeCSS(options?: RemoveCSSOptions): void;

    /** Returns the raw extracted CSS string for server-side rendering. */
    export function getRawCSS(): string;
}
