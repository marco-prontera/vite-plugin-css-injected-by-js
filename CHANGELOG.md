# Changelog

## Unreleased

### Changed

- The virtual module tracks each injection target independently. Use `removeCSS({ target })` to clean up one element or shadow root, or `removeCSS()` to clean up all targets. Repeated injection and removal are safe.
- Lazy-loaded CSS now reaches every active target in production builds. Calling `injectCSS` again applies any CSS loaded while that target was inactive.
- In development, multiple targets can receive Vite HMR updates at the same time.
