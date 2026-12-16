(() => {
  'use strict';

  const overlay = document.getElementById('sentinel-preloader');
  const eqContainer = document.getElementById('preloader-eq');
  const pctEl = document.getElementById('preloader-pct');
  const statusEl = document.getElementById('preloader-status');
  const progressFill = document.getElementById('preloader-progress-fill');

  const REDUCED_MOTION =
    typeof window !== 'undefined' &&
    window.matchMedia &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  function revealImmediately() {
    if (overlay) {
      overlay.classList.add('is-hidden');
      overlay.setAttribute('aria-hidden', 'true');
      overlay.remove();
    }
    document.documentElement.classList.remove('is-preloading');
    document.body.classList.add('is-revealed');
    window.dispatchEvent(new CustomEvent('sentinel:revealed'));
  }

  if (!overlay || REDUCED_MOTION) {
    revealImmediately();
    return;
  }

  document.documentElement.classList.add('is-preloading');

  // Build 24 amber equalizer / scan pulse bars: #ea580c -> #f59e0b -> #fbbf24
  const BAR_COUNT = 24;
  const bars = [];
  if (eqContainer) {
    const frag = document.createDocumentFragment();
    for (let i = 0; i < BAR_COUNT; i++) {
      const t = i / (BAR_COUNT - 1);
      let r;
      let g;
      let b;
      if (t < 0.5) {
        const k = t * 2;
        r = Math.round(234 + (245 - 234) * k);
        g = Math.round(88 + (158 - 88) * k);
        b = Math.round(12 + (11 - 12) * k);
      } else {
        const k = (t - 0.5) * 2;
        r = Math.round(245 + (251 - 245) * k);
        g = Math.round(158 + (191 - 158) * k);
        b = Math.round(11 + (36 - 11) * k);
      }

      const bar = document.createElement('span');
      bar.className = 'preloader-eq-bar';
      bar.style.setProperty('--bar-color', `rgb(${r}, ${g}, ${b})`);
      bar.style.setProperty('--bar-glow', `rgba(${r}, ${g}, ${b}, 0.45)`);
      frag.appendChild(bar);
      bars.push(bar);
    }
    eqContainer.innerHTML = '';
    eqContainer.appendChild(frag);
  }

  const MIN_MS = 780;
  const MAX_MS = 2000;
  const startTime = performance.now();

  let bgDone = false;
  let fontsDone = false;
  let finishing = false;
  let rafId = 0;

  const bgPromise = window.SentinelBgReady instanceof Promise ? window.SentinelBgReady : Promise.resolve();
  bgPromise.then(() => {
    bgDone = true;
  });

  if (document.fonts && document.fonts.ready) {
    document.fonts.ready.then(() => {
      fontsDone = true;
    });
  } else {
    fontsDone = true;
  }

  function updateEqualizer(progress, elapsedSec, locked) {
    if (!bars.length) return;
    const scanCenter = (progress * 1.15) % 1.15;
    for (let i = 0; i < BAR_COUNT; i++) {
      const u = i / (BAR_COUNT - 1);
      const arch = Math.sin(u * Math.PI);
      const env = 0.3 + 0.7 * Math.pow(arch, 0.72);

      let h;
      if (locked) {
        h = 0.38 + 0.54 * env * (0.8 + 0.2 * Math.cos((u - 0.5) * Math.PI * 3));
      } else {
        const sweep = Math.exp(-Math.pow((u - scanCenter) * 4.8, 2));
        const wave1 = Math.sin(u * Math.PI * 3.2 - elapsedSec * 6.4);
        const wave2 = Math.cos(u * Math.PI * 5.4 + elapsedSec * 3.8);
        const combined = 0.44 + 0.24 * wave1 + 0.14 * wave2 + 0.32 * sweep;
        const energyRamp = 0.42 + 0.58 * Math.min(1, progress * 1.12);
        h = Math.max(0.14, Math.min(1, combined * env * energyRamp + 0.08));
      }

      const bar = bars[i];
      bar.style.transform = `scaleY(${h.toFixed(3)})`;
      bar.style.opacity = (0.42 + h * 0.58).toFixed(3);
    }
  }

  function finishPreloader() {
    if (finishing) return;
    finishing = true;
    cancelAnimationFrame(rafId);

    if (pctEl) pctEl.textContent = '100%';
    if (statusEl) statusEl.textContent = 'System Guard ready';
    if (progressFill) progressFill.style.transform = 'scaleX(1)';
    overlay.classList.add('is-locked');
    updateEqualizer(1, (performance.now() - startTime) * 0.001, true);

    setTimeout(() => {
      document.documentElement.classList.remove('is-preloading');
      document.body.classList.add('is-revealed');
      overlay.classList.add('is-lifting');
      overlay.setAttribute('aria-hidden', 'true');
      window.dispatchEvent(new CustomEvent('sentinel:revealed'));

      setTimeout(() => {
        if (overlay.parentNode) overlay.remove();
      }, 600);
    }, 150);
  }

  function tick(now) {
    if (finishing) return;
    const elapsed = now - startTime;
    const elapsedSec = elapsed * 0.001;
    const ready = bgDone && fontsDone;

    let progress;
    if (ready) {
      const linear = Math.min(1, elapsed / MIN_MS);
      progress = 1 - Math.pow(1 - linear, 2.2);
    } else {
      const raw = Math.min(1, elapsed / MAX_MS);
      progress = Math.min(0.88, 1 - Math.pow(1 - raw, 2.1));
    }

    const pct = Math.min(99, Math.floor(progress * 100));
    if (pctEl) pctEl.textContent = `${String(pct).padStart(2, '0')}%`;
    if (progressFill) progressFill.style.transform = `scaleX(${Math.max(0.04, progress).toFixed(3)})`;

    if (statusEl) {
      if (progress < 0.38) {
        statusEl.textContent = 'Warming WebGL shader';
      } else if (progress < 0.84) {
        statusEl.textContent = 'Mounting DWM Acrylic';
      } else {
        statusEl.textContent = 'System Guard ready';
      }
    }

    updateEqualizer(progress, elapsedSec, false);

    if ((ready && elapsed >= MIN_MS) || elapsed >= MAX_MS) {
      finishPreloader();
      return;
    }

    rafId = requestAnimationFrame(tick);
  }

  rafId = requestAnimationFrame(tick);
})();
