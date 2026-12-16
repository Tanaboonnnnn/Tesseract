// Installed by Tauri in the main application document; there is no web/HTTP API.
function installReferenceHandoff(origin, bridgePath) {
  if (window.top !== window || window.location.origin !== origin) return;
  const assign = window.location.assign.bind(window.location);

  Object.defineProperty(window, "__tesseractOpenReference", {
    value(event) {
      // Not available to a synthetic click, raw Markdown, or sandboxed lesson HTML.
      if (!(event instanceof MouseEvent) || !event.isTrusted || event.defaultPrevented ||
          !((event.type === "click" && event.button === 0) ||
            (event.type === "auxclick" && event.button === 1))) return false;
      const link = event.composedPath().find(node =>
        node instanceof HTMLAnchorElement && node.hasAttribute("data-tesseract-reference"));
      if (!link) return false;
      const href = link.href;
      if (href.length > 8192 || !/^https?:\/\//i.test(href)) return false;
      let url;
      try { url = new URL(href); } catch { return false; }
      if (!url.hostname || url.username || url.password || url.origin === origin) return false;

      // Encode in a fragment, which is not sent to the loopback HTTP server.
      // The shell recognizes the random path, cancels navigation, and opens the browser.
      assign(bridgePath + "#url=" + encodeURIComponent(url.href));
      return true;
    },
  });
}
