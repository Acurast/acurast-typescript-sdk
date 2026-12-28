# Changelog

## 1.2.0

### Changed

- **Behaviour change: the DevTools API URL is validated.** `getDevtoolsViewKey` (`apiUrl`) and `injectDevtoolsSnippet` (`devtoolsApiUrl`) now throw unless the URL is `https://`, or `http://` on a loopback host (`localhost`, `127.0.0.0/8`, `[::1]`). URLs with credentials, a query string or a fragment are rejected too. The check runs before a request is signed and before the bundle is modified.

### Fixed

- `injectDevtoolsSnippet` embeds the API URL as a JSON string literal, so characters in the URL can no longer change the injected code.
