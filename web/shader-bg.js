(() => {
  'use strict';

  const canvas = document.getElementById('bg-shader-canvas');
  const REDUCED_MOTION =
    typeof window !== 'undefined' &&
    window.matchMedia &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  // Shared reactive signal bus updated by app.js when interacting with Sentinel Console
  window.SentinelSignalBus = window.SentinelSignalBus || {
    energy: 0.14,
    pulse: 0.0,
    nerdMode: false,
    workspace: 'guard',
  };

  let resolveReady;
  let readyResolved = false;
  window.SentinelBgReady = new Promise((resolve) => {
    resolveReady = resolve;
  });

  function markReady() {
    if (readyResolved) return;
    readyResolved = true;
    resolveReady();
  }

  // Safety timeout so preloader never stalls on slow or software GPUs
  const readyFallbackTimer = setTimeout(markReady, 900);

  if (!canvas) {
    clearTimeout(readyFallbackTimer);
    markReady();
    return;
  }

  const MAX_DPR = 1.75;
  let width = 1;
  let height = 1;
  let dpr = 1;
  let rafId = 0;
  let paused = false;
  const startTime = performance.now();

  const pointer = {
    tx: 0.5,
    ty: 0.45,
    x: 0.5,
    y: 0.45,
    activeTarget: 0.0,
    active: 0.0,
  };

  const scrollState = {
    y: window.scrollY || 0,
    smoothY: window.scrollY || 0,
    vel: 0.0,
  };

  let smoothEnergy = 0.14;
  let smoothPulse = 0.0;
  let smoothNerd = 0.0;

  window.addEventListener(
    'pointermove',
    (ev) => {
      if (ev.pointerType === 'touch') return;
      pointer.tx = Math.max(0, Math.min(1, ev.clientX / Math.max(1, window.innerWidth)));
      pointer.ty = Math.max(0, Math.min(1, 1.0 - ev.clientY / Math.max(1, window.innerHeight)));
      pointer.activeTarget = 1.0;
    },
    { passive: true },
  );

  window.addEventListener(
    'pointerleave',
    () => {
      pointer.activeTarget = 0.0;
    },
    { passive: true },
  );

  window.addEventListener(
    'scroll',
    () => {
      scrollState.y = window.scrollY || 0;
    },
    { passive: true },
  );

  function stepSignals() {
    const bus = window.SentinelSignalBus || {};
    const targetEnergy = typeof bus.energy === 'number' ? bus.energy : 0.14;
    const targetNerd = bus.nerdMode ? 1.0 : 0.0;

    if (typeof bus.pulse === 'number' && bus.pulse > 0.001) {
      bus.pulse *= 0.91;
    } else if (typeof bus.pulse === 'number') {
      bus.pulse = 0.0;
    }
    const targetPulse = typeof bus.pulse === 'number' ? bus.pulse : 0.0;

    // Damped cursor inertia
    pointer.x += (pointer.tx - pointer.x) * 0.055;
    pointer.y += (pointer.ty - pointer.y) * 0.055;
    pointer.active += (pointer.activeTarget - pointer.active) * 0.05;

    // Scroll depth & velocity inertia
    const prevSmoothY = scrollState.smoothY;
    scrollState.smoothY += (scrollState.y - scrollState.smoothY) * 0.07;
    const instantVel = (scrollState.smoothY - prevSmoothY) / Math.max(1, height);
    scrollState.vel += (instantVel * 16.0 - scrollState.vel) * 0.12;

    smoothEnergy += (targetEnergy - smoothEnergy) * 0.08;
    smoothPulse += (targetPulse - smoothPulse) * 0.16;
    smoothNerd += (targetNerd - smoothNerd) * 0.08;
  }

  // =========================================================================
  // WEBGL1 FRAGMENT SHADER — OBSIDIAN VELVET CLOUDS + WARM AMBER AURORA
  // =========================================================================
  const VERT_SRC = `
    attribute vec2 a_pos;
    void main() {
      gl_Position = vec4(a_pos, 0.0, 1.0);
    }
  `;

  const FRAG_SRC = `
    precision highp float;

    uniform vec2 u_res;
    uniform float u_time;
    uniform vec2 u_mouse;
    uniform float u_mouseActive;
    uniform float u_scroll;
    uniform float u_scrollVel;
    uniform float u_energy;
    uniform float u_pulse;
    uniform float u_nerd;

    float hash21(vec2 p) {
      p = fract(p * vec2(127.1, 311.7));
      p += dot(p, p + 41.23);
      return fract(p.x * p.y);
    }

    float noise(vec2 p) {
      vec2 i = floor(p);
      vec2 f = fract(p);
      vec2 u = f * f * (3.0 - 2.0 * f);
      float a = hash21(i);
      float b = hash21(i + vec2(1.0, 0.0));
      float c = hash21(i + vec2(0.0, 1.0));
      float d = hash21(i + vec2(1.0, 1.0));
      return mix(mix(a, b, u.x), mix(c, d, u.x), u.y);
    }

    mat2 rot2(float a) {
      float c = cos(a);
      float s = sin(a);
      return mat2(c, -s, s, c);
    }

    float fbm(vec2 p) {
      float v = 0.0;
      float amp = 0.52;
      mat2 m = mat2(0.80, -0.60, 0.60, 0.80);
      for (int i = 0; i < 4; i++) {
        v += amp * noise(p);
        p = m * p * 2.02 + vec2(2.1, 8.7);
        amp *= 0.49;
      }
      return v;
    }

    vec3 acesFilm(vec3 x) {
      return clamp((x * (2.51 * x + 0.03)) / (x * (2.43 * x + 0.59) + 0.14), 0.0, 1.0);
    }

    void main() {
      vec2 uv = gl_FragCoord.xy / u_res.xy;
      float aspect = u_res.x / max(1.0, u_res.y);

      vec2 p = (uv - vec2(0.5, 0.54)) * vec2(aspect, 1.0);
      vec2 mPos = (u_mouse - vec2(0.5, 0.54)) * vec2(aspect, 1.0);

      float scrollClamped = clamp(u_scroll, 0.0, 1.0);
      float scrollVelClamped = clamp(u_scrollVel, -0.35, 0.35);

      // Gentle scroll parallax & cursor gravitational bend
      p.y -= scrollClamped * 0.30;
      p.x += sin(scrollClamped * 3.14159) * 0.045;
      p.y += scrollVelClamped * 0.11;

      vec2 toMouse = p - mPos;
      float mDist = length(toMouse);
      float mPull = exp(-mDist * mDist * 2.5) * u_mouseActive;
      p -= toMouse * (mPull * 0.075);

      float t = u_time * 0.11;
      float scrollPhase = scrollClamped * 1.9 + scrollVelClamped * 0.5;
      float reactive = clamp(u_energy * 0.75 + u_pulse * 0.7 + u_nerd * 0.2, 0.0, 1.4);

      // Two-stage domain-warped obsidian velvet clouds
      vec2 pFar = p + vec2(0.0, scrollClamped * 0.12);
      vec2 q = vec2(
        fbm(pFar * 1.38 + vec2(t * 0.75, -t * 0.40)),
        fbm(pFar * 1.38 + vec2(-t * 0.50 + 2.9, t * 0.60 + 1.3))
      );

      vec2 pNear = p - vec2(0.0, scrollClamped * 0.16);
      vec2 r = vec2(
        fbm(pNear * 2.05 + q * 1.65 + vec2(t * 0.44 + scrollClamped * 0.22, 2.1)),
        fbm(pNear * 2.05 + q * 1.55 + vec2(-t * 0.38, -1.7 - scrollClamped * 0.18))
      );

      float f = fbm(p * 1.65 + r * 1.4);

      // Deep Obsidian Charcoal studio base (#08080c -> #0e0c11)
      vec3 obsidianDeep = vec3(0.0314, 0.0314, 0.0471); // #08080c
      vec3 obsidianVelvet = vec3(0.0549, 0.0471, 0.0588); // warm-tinted dark charcoal
      vec3 col = mix(obsidianDeep, obsidianVelvet, smoothstep(0.0, 1.0, uv.y * 0.78 + f * 0.26 - scrollClamped * 0.06));

      // Restrained Warm Amber-Orange palette (never flooded)
      vec3 cEmber = vec3(0.9176, 0.3451, 0.0471); // #ea580c
      vec3 cAmber = vec3(0.9608, 0.6196, 0.0431); // #f59e0b
      vec3 cGold  = vec3(0.9843, 0.7490, 0.1412); // #fbbf24

      // Soft volumetric crown above hero
      vec2 crownP = (uv - vec2(0.5, 0.80 - scrollClamped * 0.15)) * vec2(aspect * 0.68, 1.3);
      float crownMask = exp(-dot(crownP, crownP) * 1.65);

      // Slow velvet cloud highlights
      float cloudA = smoothstep(0.42, 0.88, f + q.x * 0.22) * (0.42 + crownMask * 0.75);
      float cloudB = smoothstep(0.48, 0.92, r.x * 0.65 + r.y * 0.45) * (0.35 + crownMask * 0.65);

      // Restrained warm amber aurora ribbons drifting slowly across obsidian
      vec2 bp = rot2(-0.28 + scrollClamped * 0.12) * (p + vec2(0.0, 0.12));
      float wave1 = sin(bp.x * 2.7 + t * 1.6 + scrollPhase * 0.8 + q.x * 2.2) * 0.15;
      float ribbon1 = exp(-pow(abs(bp.y - wave1 - 0.10) * 6.4, 1.65));

      float wave2 = cos(bp.x * 2.1 - t * 1.3 - scrollPhase * 0.65 + r.y * 2.3) * 0.19;
      float ribbon2 = exp(-pow(abs(bp.y - wave2 + 0.16) * 7.2, 1.7));

      // Subtle vertical amber slit echo (homage to Sentinel split-hex icon)
      float slitDist = abs(uv.x - 0.5 + (q.x - 0.5) * 0.04);
      float slitGlow = exp(-slitDist * 26.0) * smoothstep(0.15, 0.95, uv.y) * (0.28 + crownMask * 0.5);

      float velEnergy = abs(scrollVelClamped);
      float lift = 0.88 + reactive * 0.52 + velEnergy * 0.22;

      vec3 ribbonMix = mix(cEmber, cAmber, smoothstep(0.22, 0.75, uv.x + (q.x - 0.5) * 0.22));
      ribbonMix = mix(ribbonMix, cGold, smoothstep(0.58, 0.95, uv.x) * (0.45 + u_nerd * 0.35));

      vec3 aurora = vec3(0.0);
      aurora += mix(cEmber, cAmber, r.x) * cloudA * 0.085 * lift;
      aurora += ribbonMix * cloudB * 0.068 * lift;

      aurora += mix(cEmber, cAmber, 0.55) * ribbon1 * (0.072 + reactive * 0.048) * (0.4 + 0.6 * crownMask);
      aurora += mix(cAmber, cGold, 0.50) * ribbon2 * (0.048 + (u_pulse + velEnergy * 0.3) * 0.055);
      aurora += mix(cAmber, cGold, 0.65) * slitGlow * (0.055 + u_pulse * 0.045);

      // Subtle cursor amber aura (very restrained)
      float spot = exp(-mDist * mDist * 4.8) * u_mouseActive;
      vec3 spotColor = mix(cEmber, cAmber, smoothstep(0.2, 0.85, u_mouse.x));
      aurora += spotColor * spot * (0.082 + reactive * 0.03);

      // Keep hero typography zone calm & dark for crisp WCAG contrast
      float heroCalm = mix(0.56, 1.0, smoothstep(0.12, 0.74, length((uv - vec2(0.5, 0.64)) * vec2(1.15, 1.5))));
      col += aurora * heroCalm;

      // Rich vignette anchoring edges in deep obsidian
      float vignette = 1.0 - smoothstep(0.45, 1.38, length((uv - 0.5) * vec2(1.16, 1.05)));
      col *= mix(0.64, 1.0, vignette);

      col = acesFilm(col * 1.02);

      // Micro film-grain dithering to eliminate dark gradient banding
      float grain = (hash21(gl_FragCoord.xy + fract(u_time) * 197.3) - 0.5) * (1.8 / 255.0);
      col = clamp(col + grain, 0.0, 1.0);

      gl_FragColor = vec4(col, 1.0);
    }
  `;

  function compileShader(gl, type, source) {
    const sh = gl.createShader(type);
    if (!sh) return null;
    gl.shaderSource(sh, source);
    gl.compileShader(sh);
    if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
      gl.deleteShader(sh);
      return null;
    }
    return sh;
  }

  function initWebGL() {
    const gl =
      canvas.getContext('webgl', {
        alpha: false,
        antialias: false,
        depth: false,
        stencil: false,
        powerPreference: 'high-performance',
        preserveDrawingBuffer: false,
      }) || canvas.getContext('experimental-webgl');

    if (!gl) return null;

    const vs = compileShader(gl, gl.VERTEX_SHADER, VERT_SRC);
    const fs = compileShader(gl, gl.FRAGMENT_SHADER, FRAG_SRC);
    if (!vs || !fs) return null;

    const prog = gl.createProgram();
    gl.attachShader(prog, vs);
    gl.attachShader(prog, fs);
    gl.linkProgram(prog);

    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
      gl.deleteProgram(prog);
      return null;
    }

    const buf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(
      gl.ARRAY_BUFFER,
      new Float32Array([-1, -1, 1, -1, -1, 1, -1, 1, 1, -1, 1, 1]),
      gl.STATIC_DRAW,
    );

    const posLoc = gl.getAttribLocation(prog, 'a_pos');
    gl.useProgram(prog);
    gl.enableVertexAttribArray(posLoc);
    gl.vertexAttribPointer(posLoc, 2, gl.FLOAT, false, 0, 0);

    const uniforms = {
      res: gl.getUniformLocation(prog, 'u_res'),
      time: gl.getUniformLocation(prog, 'u_time'),
      mouse: gl.getUniformLocation(prog, 'u_mouse'),
      mouseActive: gl.getUniformLocation(prog, 'u_mouseActive'),
      scroll: gl.getUniformLocation(prog, 'u_scroll'),
      scrollVel: gl.getUniformLocation(prog, 'u_scrollVel'),
      energy: gl.getUniformLocation(prog, 'u_energy'),
      pulse: gl.getUniformLocation(prog, 'u_pulse'),
      nerd: gl.getUniformLocation(prog, 'u_nerd'),
    };

    function resizeGL() {
      dpr = Math.min(window.devicePixelRatio || 1, MAX_DPR);
      width = Math.max(1, window.innerWidth);
      height = Math.max(1, window.innerHeight);
      canvas.width = Math.max(1, Math.floor(width * dpr));
      canvas.height = Math.max(1, Math.floor(height * dpr));
      canvas.style.width = `${width}px`;
      canvas.style.height = `${height}px`;
      gl.viewport(0, 0, canvas.width, canvas.height);
    }

    function renderGL(now) {
      stepSignals();
      const t = REDUCED_MOTION ? 3.8 : (now - startTime) * 0.001;
      const docScrollRange = Math.max(1, document.documentElement.scrollHeight - height);
      const scrollNorm = Math.max(0, Math.min(1, scrollState.smoothY / docScrollRange));

      gl.useProgram(prog);
      gl.uniform2f(uniforms.res, canvas.width, canvas.height);
      gl.uniform1f(uniforms.time, t);
      gl.uniform2f(uniforms.mouse, pointer.x, pointer.y);
      gl.uniform1f(uniforms.mouseActive, pointer.active);
      gl.uniform1f(uniforms.scroll, scrollNorm);
      gl.uniform1f(uniforms.scrollVel, scrollState.vel);
      gl.uniform1f(uniforms.energy, smoothEnergy);
      gl.uniform1f(uniforms.pulse, smoothPulse);
      gl.uniform1f(uniforms.nerd, smoothNerd);

      gl.drawArrays(gl.TRIANGLES, 0, 6);

      clearTimeout(readyFallbackTimer);
      markReady();

      if (!REDUCED_MOTION && !paused) {
        rafId = requestAnimationFrame(renderGL);
      }
    }

    canvas.addEventListener('webglcontextlost', (ev) => {
      ev.preventDefault();
      paused = true;
      cancelAnimationFrame(rafId);
    });

    canvas.addEventListener('webglcontextrestored', () => {
      paused = document.hidden;
      if (!paused && !REDUCED_MOTION) {
        rafId = requestAnimationFrame(renderGL);
      }
    });

    resizeGL();
    renderGL(performance.now());

    return {
      resize: resizeGL,
      renderOnce: () => renderGL(performance.now()),
      resume: () => {
        cancelAnimationFrame(rafId);
        rafId = requestAnimationFrame(renderGL);
      },
    };
  }

  // =========================================================================
  // CANVAS 2D OBSIDIAN-AMBER FALLBACK (When WebGL1 is unavailable)
  // =========================================================================
  function initCanvas2DFallback() {
    const ctx = canvas.getContext('2d', { alpha: false });
    if (!ctx) {
      clearTimeout(readyFallbackTimer);
      markReady();
      return null;
    }

    function resize2D() {
      dpr = Math.min(window.devicePixelRatio || 1, MAX_DPR);
      width = Math.max(1, window.innerWidth);
      height = Math.max(1, window.innerHeight);
      canvas.width = Math.max(1, Math.floor(width * dpr));
      canvas.height = Math.max(1, Math.floor(height * dpr));
      canvas.style.width = `${width}px`;
      canvas.style.height = `${height}px`;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    }

    function drawRibbonOrb(cx, cy, radius, r, g, b, alpha) {
      const grad = ctx.createRadialGradient(cx, cy, 0, cx, cy, radius);
      grad.addColorStop(0, `rgba(${r}, ${g}, ${b}, ${alpha.toFixed(3)})`);
      grad.addColorStop(0.55, `rgba(${r}, ${g}, ${b}, ${(alpha * 0.3).toFixed(3)})`);
      grad.addColorStop(1, 'rgba(8, 8, 12, 0)');
      ctx.fillStyle = grad;
      ctx.fillRect(0, 0, width, height);
    }

    function render2D(now) {
      stepSignals();
      const t = REDUCED_MOTION ? 0 : (now - startTime) * 0.00042;
      const docRange = Math.max(1, document.documentElement.scrollHeight - height);
      const scrollNorm = Math.max(0, Math.min(1, scrollState.smoothY / docRange));
      const boost = 1 + smoothEnergy * 0.4 + smoothPulse * 0.35;

      const bg = ctx.createLinearGradient(0, 0, 0, height);
      bg.addColorStop(0, '#0c0b10');
      bg.addColorStop(0.55, '#08080c');
      bg.addColorStop(1, '#060609');
      ctx.fillStyle = bg;
      ctx.fillRect(0, 0, width, height);

      ctx.globalCompositeOperation = 'screen';
      const maxDim = Math.max(width, height);

      drawRibbonOrb(
        width * (0.34 + Math.sin(t + scrollNorm * 1.2) * 0.07),
        height * (0.22 + scrollNorm * 0.14 + Math.cos(t * 0.7) * 0.04),
        maxDim * 0.5,
        234,
        88,
        12,
        Math.min(0.16, 0.10 * boost),
      );

      drawRibbonOrb(
        width * (0.64 + Math.cos(t * 0.65) * 0.08),
        height * (0.28 + Math.sin(t * 0.8) * 0.05),
        maxDim * 0.46,
        245,
        158,
        11,
        Math.min(0.14, 0.085 * boost),
      );

      if (pointer.active > 0.02) {
        drawRibbonOrb(
          pointer.x * width,
          (1 - pointer.y) * height,
          maxDim * 0.3,
          251,
          191,
          36,
          0.07 * pointer.active,
        );
      }

      ctx.globalCompositeOperation = 'source-over';

      clearTimeout(readyFallbackTimer);
      markReady();

      if (!REDUCED_MOTION && !paused) {
        rafId = requestAnimationFrame(render2D);
      }
    }

    resize2D();
    render2D(performance.now());

    return {
      resize: resize2D,
      renderOnce: () => render2D(performance.now()),
      resume: () => {
        cancelAnimationFrame(rafId);
        rafId = requestAnimationFrame(render2D);
      },
    };
  }

  const renderer = initWebGL() || initCanvas2DFallback();
  if (!renderer) return;

  let resizeTimer = null;
  window.addEventListener('resize', () => {
    if (resizeTimer) clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => {
      renderer.resize();
      if (REDUCED_MOTION) renderer.renderOnce();
    }, 90);
  });

  document.addEventListener('visibilitychange', () => {
    paused = document.hidden;
    if (!paused && !REDUCED_MOTION) {
      renderer.resume();
    } else if (paused) {
      cancelAnimationFrame(rafId);
    }
  });
})();
