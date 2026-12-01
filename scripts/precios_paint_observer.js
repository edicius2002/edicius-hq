/* global window, document, innerWidth, innerHeight, requestAnimationFrame */
// Installed in the HQ parent document before the navigation link is clicked.
(link) => {
  window.__preciosPaint = null;
  link.addEventListener(
    'click',
    (event) => {
      const state = { start: performance.timeOrigin + event.timeStamp, marks: {}, stopped: false };
      window.__preciosPaint = state;
      let previouslyVisible = new Set();

      function visible(node, frame) {
        if (!node?.checkVisibility({ opacityProperty: true, visibilityProperty: true }))
          return false;
        const r = node.getBoundingClientRect();
        const f = frame.getBoundingClientRect();
        const x = f.left + frame.clientLeft,
          y = f.top + frame.clientTop;
        return (
          r.width > 0 &&
          r.height > 0 &&
          Math.max(r.left + x, x, 0) < Math.min(r.right + x, x + frame.clientWidth, innerWidth) &&
          Math.max(r.top + y, y, 0) < Math.min(r.bottom + y, y + frame.clientHeight, innerHeight)
        );
      }

      function sample() {
        if (state.stopped) return;
        const frame = document.querySelector('iframe[title="Precios PE"]');
        const doc = frame?.contentDocument;
        const nowVisible = new Set();
        if (doc && frame.checkVisibility({ opacityProperty: true, visibilityProperty: true })) {
          const items = doc.querySelectorAll('#featured-deals .tarjeta-deal, #portada-resto tr');
          for (const item of items) {
            const name = item.querySelector('.nombre-deal, .nombre');
            const price = item.querySelector('.deal-precios strong, .precio');
            if (
              visible(name, frame) &&
              visible(price, frame) &&
              name.textContent.trim() &&
              /\d/.test(price.textContent)
            ) {
              nowVisible.add('offer');
              break;
            }
          }
          for (const node of doc.querySelectorAll(
            '#featured-deals .sin-datos, #portada-resto .sin-datos, #portada-resto .vacio, #portada [role="alert"], #portada [role="status"], body > pre',
          )) {
            if (!visible(node, frame)) continue;
            const value = node.textContent.trim();
            if (/could not load|unavailable|timed out|"error"\s*:/i.test(value))
              nowVisible.add('error');
            else if (
              /^no recorded opportunities|^no drops recorded|^no (?:product )?categories\b/i.test(
                value,
              )
            )
              nowVisible.add('empty');
          }
        }
        // Confirm the state survived a paint opportunity; exclude transient skeletons.
        for (const kind of nowVisible) {
          if (previouslyVisible.has(kind) && !(kind in state.marks)) {
            state.marks[kind] = Math.round(
              performance.timeOrigin + performance.now() - state.start,
            );
          }
        }
        previouslyVisible = nowVisible;
        requestAnimationFrame(sample);
      }
      requestAnimationFrame(sample);
    },
    { capture: true, once: true },
  );
};
