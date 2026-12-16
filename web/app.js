(() => {
  'use strict';

  const REPO_SLUG = 'Banisher2005/Sentinel';
  const FALLBACK_VERSION = 'v0.1.0';

  const REDUCED_MOTION =
    typeof window !== 'undefined' &&
    window.matchMedia &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  const COARSE_POINTER =
    typeof window !== 'undefined' &&
    window.matchMedia &&
    window.matchMedia('(pointer: coarse)').matches;

  const CHECKSUMS = {
    exe: {
      file: 'Sentinel.exe',
      sha256: '7738f2b75b46a7fd11d4587eb7ff92005bf6289b54309dae9bc3583dbc66c32e',
    },
    nsis: {
      file: 'Sentinel_0.1.0_x64-setup.exe',
      sha256: '75318d186aad8674e3b2360bdbebc03a757ebbaaaebe669a5f8bbd7560146bbe',
    },
    msi: {
      file: 'Sentinel_0.1.0_x64_en-US.msi',
      sha256: '1764997498f48269df2e265a88c16a531ab31af72967262a6381d66578dada70',
    },
  };

  function pulseShader(amount = 0.45) {
    if (window.SentinelSignalBus) {
      window.SentinelSignalBus.pulse = Math.min(1.0, Math.max(window.SentinelSignalBus.pulse || 0, amount));
    }
  }

  // =========================================================================
  // NAVBAR SLIDING PILL, SCROLL SPY & MOBILE DRAWER
  // =========================================================================
  const refreshHandlers = [];
  function runAllRefreshes() {
    refreshHandlers.forEach((fn) => fn());
  }

  function initNavbar() {
    const header = document.querySelector('[data-topbar]');
    const nav = document.querySelector('[data-main-nav]');
    const pill = document.querySelector('[data-nav-pill]');
    const navLinks = Array.from(document.querySelectorAll('.nav-link[data-nav-target]'));
    const mobileBtn = document.querySelector('[data-mobile-toggle]');
    const drawer = document.getElementById('mobile-nav-drawer');

    const moveNavPill = (linkEl) => {
      if (!nav || !pill || !linkEl) return;
      const navRect = nav.getBoundingClientRect();
      const linkRect = linkEl.getBoundingClientRect();
      if (!navRect.width || !linkRect.width) return;
      pill.style.width = `${linkRect.width.toFixed(1)}px`;
      pill.style.transform = `translateX(${(linkRect.left - navRect.left).toFixed(1)}px)`;
      pill.style.opacity = '1';
    };

    const setActiveNav = (id) => {
      let target = navLinks.find((l) => l.dataset.navTarget === id) || navLinks[0];
      navLinks.forEach((l) => l.classList.toggle('is-active', l === target));
      moveNavPill(target);
    };

    const sections = ['console', 'capabilities', 'safety', 'download']
      .map((id) => ({ id, el: document.getElementById(id) }))
      .filter((s) => s.el);

    const syncScrollNav = () => {
      if (header) header.classList.toggle('is-scrolled', window.scrollY > 24);
      const probe = window.scrollY + window.innerHeight * 0.34;
      let activeId = sections[0]?.id || 'console';
      for (const sec of sections) {
        if (sec.el.offsetTop <= probe) activeId = sec.id;
      }
      setActiveNav(activeId);
    };

    navLinks.forEach((link) => {
      link.addEventListener('click', () => {
        setActiveNav(link.dataset.navTarget);
      });
    });

    if (mobileBtn && drawer) {
      const setDrawer = (open) => {
        drawer.hidden = !open;
        mobileBtn.setAttribute('aria-expanded', open ? 'true' : 'false');
      };

      mobileBtn.addEventListener('click', () => {
        setDrawer(drawer.hidden);
      });

      drawer.querySelectorAll('[data-mobile-link]').forEach((el) => {
        el.addEventListener('click', () => setDrawer(false));
      });

      document.addEventListener('keydown', (ev) => {
        if (ev.key === 'Escape' && !drawer.hidden) setDrawer(false);
      });
    }

    syncScrollNav();
    window.addEventListener('scroll', syncScrollNav, { passive: true });
    window.addEventListener('resize', syncScrollNav, { passive: true });
    refreshHandlers.push(syncScrollNav);
  }

  // =========================================================================
  // SCROLL-TIED TOP 2PX AMBER PROGRESS HAIRLINE
  // =========================================================================
  function initScrollProgress() {
    const bar = document.querySelector('[data-scroll-progress]');
    if (!bar) return;

    const syncProgress = () => {
      const docRange = Math.max(1, document.documentElement.scrollHeight - window.innerHeight);
      const ratio = Math.max(0, Math.min(1, window.scrollY / docRange));
      bar.style.transform = `scaleX(${ratio.toFixed(4)})`;
    };

    syncProgress();
    window.addEventListener('scroll', syncProgress, { passive: true });
    window.addEventListener('resize', syncProgress, { passive: true });
    refreshHandlers.push(syncProgress);
  }

  // =========================================================================
  // 21ST.DEV MOUSE-TRACKING SPOTLIGHT BENTO & CONSOLE CARDS
  // =========================================================================
  function initSpotlightCards() {
    if (COARSE_POINTER || REDUCED_MOTION) return;
    const cards = Array.from(document.querySelectorAll('[data-spotlight-card]'));
    cards.forEach((card) => {
      card.addEventListener('pointermove', (ev) => {
        if (ev.pointerType === 'touch') return;
        const rect = card.getBoundingClientRect();
        const x = ev.clientX - rect.left;
        const y = ev.clientY - rect.top;
        card.style.setProperty('--spot-x', `${x.toFixed(1)}px`);
        card.style.setProperty('--spot-y', `${y.toFixed(1)}px`);
        card.classList.add('is-spotlit');
      });

      card.addEventListener('pointerleave', () => {
        card.classList.remove('is-spotlit');
      });
    });
  }

  // =========================================================================
  // STAGGERED SCROLL REVEAL ANIMATIONS
  // =========================================================================
  function initScrollReveals() {
    const items = Array.from(document.querySelectorAll('.reveal-item'));
    if (!items.length) return;

    if (REDUCED_MOTION || typeof IntersectionObserver !== 'function') {
      items.forEach((el) => el.classList.add('is-visible'));
      return;
    }

    document.documentElement.classList.add('js-ready');

    const observer = new IntersectionObserver(
      (entries) => {
        let staggerIdx = 0;
        entries.forEach((entry) => {
          if (!entry.isIntersecting) return;
          const el = entry.target;
          el.style.transitionDelay = `${Math.min(staggerIdx * 55, 220)}ms`;
          el.classList.add('is-visible');
          observer.unobserve(el);
          staggerIdx += 1;
        });
      },
      { rootMargin: '0px 0px -6% 0px', threshold: 0.05 },
    );

    items.forEach((el) => observer.observe(el));
  }

  // =========================================================================
  // INTERACTIVE SENTINEL CONSOLE (WORKSPACES + HYGIENE + LEFTOVERS + FOR NERDS)
  // =========================================================================
  const WORKSPACES = {
    guard: {
      crumb: 'System Guard',
      sidebarTitle: 'System Guard',
      sidebarSub: 'Telemetry & Volumes',
      energy: 0.16,
    },
    leftovers: {
      crumb: 'Leftovers & Apps',
      sidebarTitle: 'Leftovers & Apps',
      sidebarSub: 'Orphan Sweep · Shield',
      energy: 0.24,
    },
    repair: {
      crumb: 'Settings Repair',
      sidebarTitle: 'Settings Repair',
      sidebarSub: 'Registry & Backup Vault',
      energy: 0.28,
    },
  };

  function initInteractiveConsole() {
    const tablist = document.querySelector('[data-workspace-tabs]');
    const pill = document.querySelector('[data-workspace-pill]');
    const tabs = Array.from(document.querySelectorAll('.workspace-tab[data-workspace]'));
    const panes = Array.from(document.querySelectorAll('.workspace-pane[data-pane]'));

    const crumbEl = document.querySelector('[data-console-crumb]');
    const sbNameEl = document.querySelector('[data-sidebar-ws-name]');
    const sbSubEl = document.querySelector('[data-sidebar-ws-sub]');

    let activeKey = 'guard';

    const positionPill = (tabEl) => {
      if (!tablist || !pill || !tabEl) return;
      const listRect = tablist.getBoundingClientRect();
      const tabRect = tabEl.getBoundingClientRect();
      if (!listRect.width || !tabRect.width) return;
      pill.style.width = `${tabRect.width.toFixed(1)}px`;
      pill.style.transform = `translateX(${(tabRect.left - listRect.left + tablist.scrollLeft).toFixed(1)}px)`;
    };

    const switchWorkspace = (key) => {
      const cfg = WORKSPACES[key];
      if (!cfg) return;
      activeKey = key;

      tabs.forEach((t) => {
        const isOn = t.dataset.workspace === key;
        t.classList.toggle('is-active', isOn);
        t.setAttribute('aria-selected', isOn ? 'true' : 'false');
        if (isOn) positionPill(t);
      });

      panes.forEach((p) => {
        const isOn = p.dataset.pane === key;
        p.classList.toggle('is-active', isOn);
        p.hidden = !isOn;
      });

      if (crumbEl) crumbEl.textContent = cfg.crumb;
      if (sbNameEl) sbNameEl.textContent = cfg.sidebarTitle;
      if (sbSubEl) sbSubEl.textContent = cfg.sidebarSub;

      if (window.SentinelSignalBus) {
        window.SentinelSignalBus.workspace = key;
        window.SentinelSignalBus.energy = cfg.energy;
      }
      pulseShader(0.45);
    };

    tabs.forEach((tab, idx) => {
      tab.addEventListener('click', () => {
        switchWorkspace(tab.dataset.workspace);
      });

      tab.addEventListener('keydown', (ev) => {
        if (ev.key !== 'ArrowRight' && ev.key !== 'ArrowLeft') return;
        ev.preventDefault();
        const dir = ev.key === 'ArrowRight' ? 1 : -1;
        const next = tabs[(idx + dir + tabs.length) % tabs.length];
        switchWorkspace(next.dataset.workspace);
        next.focus();
      });
    });

    const syncWorkspacePill = () => {
      const activeTab = tabs.find((t) => t.dataset.workspace === activeKey) || tabs[0];
      positionPill(activeTab);
    };
    syncWorkspacePill();
    window.addEventListener('resize', syncWorkspacePill, { passive: true });
    refreshHandlers.push(syncWorkspacePill);

    // 1. System Guard Hygiene Check Simulation
    const hygieneBtn = document.querySelector('[data-run-hygiene]');
    const scoreNumEl = document.querySelector('[data-health-score]');
    const scoreCircle = document.querySelector('[data-score-circle]');
    const scanStatusEl = document.querySelector('[data-guard-scan-status]');
    const storageValEl = document.querySelector('[data-metric-storage]');
    const memoryValEl = document.querySelector('[data-metric-memory]');
    const startupValEl = document.querySelector('[data-metric-startup]');
    const hygieneValEl = document.querySelector('[data-metric-hygiene]');
    const storageBar = document.querySelector('[data-bar-storage]');
    const memoryBar = document.querySelector('[data-bar-memory]');
    const startupBar = document.querySelector('[data-bar-startup]');
    const hygieneBar = document.querySelector('[data-bar-hygiene]');
    const cpuLoadEl = document.querySelector('[data-cpu-load]');

    let hygieneOptimized = false;

    if (hygieneBtn) {
      hygieneBtn.addEventListener('click', () => {
        hygieneOptimized = !hygieneOptimized;
        const score = hygieneOptimized ? 96 : 88;
        const metrics = hygieneOptimized
          ? { storage: 94, memory: 88, startup: 93, hygiene: 99, cpu: 'Load 9% · 3.9 GHz' }
          : { storage: 86, memory: 84, startup: 82, hygiene: 94, cpu: 'Load 14% · 3.9 GHz' };

        if (scoreNumEl) scoreNumEl.textContent = String(score);
        if (scoreCircle) {
          const circumference = 2 * Math.PI * 50;
          const offset = circumference - (score / 100) * circumference;
          scoreCircle.style.strokeDashoffset = offset.toFixed(2);
        }
        if (storageValEl) storageValEl.textContent = `${metrics.storage}%`;
        if (memoryValEl) memoryValEl.textContent = `${metrics.memory}%`;
        if (startupValEl) startupValEl.textContent = `${metrics.startup}%`;
        if (hygieneValEl) hygieneValEl.textContent = `${metrics.hygiene}%`;
        if (storageBar) storageBar.style.width = `${metrics.storage}%`;
        if (memoryBar) memoryBar.style.width = `${metrics.memory}%`;
        if (startupBar) startupBar.style.width = `${metrics.startup}%`;
        if (hygieneBar) hygieneBar.style.width = `${metrics.hygiene}%`;
        if (cpuLoadEl) cpuLoadEl.textContent = metrics.cpu;
        if (scanStatusEl) {
          scanStatusEl.textContent = hygieneOptimized
            ? 'Hygiene check complete · 2.84 GB reclaimable · Active apps protected'
            : 'Live telemetry via sysinfo · Last scan 2026-12-16 21:42';
        }
        hygieneBtn.textContent = hygieneOptimized ? 'Reset Baseline View' : 'Run Quick Hygiene Check';
        pulseShader(0.65);
      });
    }

    // 2. Leftovers & Apps Interactive Reclaim Total + Dry-Run Sweep
    const leftoverChecks = Array.from(document.querySelectorAll('.leftover-check[data-leftover-mb]'));
    const reclaimTotalEl = document.querySelector('[data-reclaim-total]');
    const sweepBtn = document.querySelector('[data-sweep-preview]');
    const sweepFeedback = document.querySelector('[data-sweep-feedback]');

    const formatSizeMb = (mb) => {
      if (mb >= 1024) return `${(mb / 1024).toFixed(2)} GB`;
      return `${mb} MB`;
    };

    const syncReclaimTotal = () => {
      const selectedMb = leftoverChecks.reduce((sum, input) => {
        if (!input.checked) return sum;
        const mb = Number(input.dataset.leftoverMb || 0);
        return sum + (Number.isFinite(mb) ? mb : 0);
      }, 0);
      if (reclaimTotalEl) reclaimTotalEl.textContent = formatSizeMb(selectedMb);
      return selectedMb;
    };

    leftoverChecks.forEach((input) => {
      input.addEventListener('change', () => {
        const mb = syncReclaimTotal();
        if (sweepFeedback) {
          sweepFeedback.textContent =
            mb > 0
              ? `Dry-Run ready · ${formatSizeMb(mb)} queued for Recycle Bin`
              : 'No leftover caches selected · Riot Client stays protected';
        }
        pulseShader(0.35);
      });
    });

    if (sweepBtn) {
      sweepBtn.addEventListener('click', () => {
        const mb = syncReclaimTotal();
        if (sweepFeedback) {
          sweepFeedback.textContent =
            mb > 0
              ? `Dry-Run OK: ${formatSizeMb(mb)} routed to Recycle Bin · Riot Client untouched`
              : 'Select at least one orphan cache above to simulate cleanup';
        }
        pulseShader(0.7);
      });
    }
    syncReclaimTotal();

    // 3. Settings Repair: Live "For Nerds" Toggle
    const nerdToggle = document.querySelector('[data-nerd-toggle]');
    const nerdStateBadge = document.querySelector('[data-nerd-state]');
    const repairHeading = document.querySelector('[data-repair-heading]');
    const repairSub = document.querySelector('[data-repair-sub]');
    const repairBackupBadge = document.querySelector('[data-repair-backup-badge]');
    const repairGuardrail = document.querySelector('[data-repair-guardrail]');
    const dualLabelNodes = Array.from(document.querySelectorAll('[data-nerd-label][data-simple-label]'));

    let nerdMode = false;

    const applyNerdMode = (enabled) => {
      nerdMode = Boolean(enabled);
      if (nerdToggle) nerdToggle.setAttribute('aria-checked', nerdMode ? 'true' : 'false');
      if (nerdStateBadge) nerdStateBadge.textContent = nerdMode ? 'ON' : 'OFF';

      if (repairHeading) {
        repairHeading.textContent = nerdMode ? 'Registry Cleaner & Hive Inspector' : 'Windows Settings Repair';
      }
      if (repairSub) {
        repairSub.textContent = nerdMode
          ? 'Showing full HKLM / HKCU / HKCR hive paths and raw REG_* value types.'
          : 'Plain-English descriptions by default. Toggle For Nerds for raw registry hives and value types.';
      }
      if (repairBackupBadge) {
        repairBackupBadge.textContent = nerdMode ? '.reg UTF-16LE' : 'Backup Ready';
      }
      if (repairGuardrail) {
        repairGuardrail.textContent = nerdMode
          ? 'Auto-export timestamped REGEDIT5 .reg snapshot to Backup Vault before key edit or delete.'
          : 'Back up Windows settings automatically before Sentinel makes any changes.';
      }

      dualLabelNodes.forEach((node) => {
        node.textContent = nerdMode ? node.dataset.nerdLabel : node.dataset.simpleLabel;
      });

      if (window.SentinelSignalBus) {
        window.SentinelSignalBus.nerdMode = nerdMode;
      }
      pulseShader(0.6);
    };

    if (nerdToggle) {
      nerdToggle.addEventListener('click', () => {
        applyNerdMode(!nerdMode);
      });
    }
  }

  // =========================================================================
  // SHA-256 CHECKSUM SELECTOR & COPY ACTION
  // =========================================================================
  function initChecksumVerifier() {
    const tabs = Array.from(document.querySelectorAll('.checksum-tab[data-sum-key]'));
    const display = document.querySelector('[data-checksum-display]');
    const copyBtn = document.querySelector('[data-copy-checksum]');
    const cmdCode = document.querySelector('.checksum-cmd code');

    let currentKey = 'exe';
    let copyTimer = null;

    const selectKey = (key) => {
      const entry = CHECKSUMS[key];
      if (!entry) return;
      currentKey = key;
      tabs.forEach((t) => t.classList.toggle('is-active', t.dataset.sumKey === key));
      if (display) display.textContent = entry.sha256;
      if (cmdCode) cmdCode.textContent = `Get-FileHash .\\${entry.file} -Algorithm SHA256`;
    };

    tabs.forEach((tab) => {
      tab.addEventListener('click', () => selectKey(tab.dataset.sumKey));
    });

    if (copyBtn) {
      copyBtn.addEventListener('click', async () => {
        const entry = CHECKSUMS[currentKey];
        if (!entry) return;
        try {
          if (navigator.clipboard && navigator.clipboard.writeText) {
            await navigator.clipboard.writeText(entry.sha256);
          } else {
            const ta = document.createElement('textarea');
            ta.value = entry.sha256;
            ta.setAttribute('readonly', '');
            ta.style.position = 'fixed';
            ta.style.opacity = '0';
            document.body.appendChild(ta);
            ta.select();
            document.execCommand('copy');
            ta.remove();
          }
          copyBtn.textContent = 'Copied';
          if (copyTimer) clearTimeout(copyTimer);
          copyTimer = setTimeout(() => {
            copyBtn.textContent = 'Copy SHA-256';
          }, 1800);
          pulseShader(0.45);
        } catch {
          copyBtn.textContent = 'Select & Ctrl+C';
        }
      });
    }

    return { selectKey };
  }

  // =========================================================================
  // GITHUB RELEASES HYDRATION (STRICT HTTPS + GITHUB HOST PINNING)
  // =========================================================================
  function formatMb(bytes) {
    if (!bytes || typeof bytes !== 'number') return '';
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  }

  function isAllowedReleaseUrl(rawUrl) {
    if (typeof rawUrl !== 'string' || !rawUrl) return false;
    try {
      const u = new URL(rawUrl);
      if (u.protocol !== 'https:') return false;
      if (u.hostname === 'github.com') {
        return u.pathname.startsWith(`/${REPO_SLUG}/`);
      }
      return (
        u.hostname === 'objects.githubusercontent.com' ||
        u.hostname === 'release-assets.githubusercontent.com'
      );
    } catch {
      return false;
    }
  }

  function extractSha256(asset) {
    if (!asset || typeof asset.digest !== 'string') return '';
    const match = asset.digest.match(/^sha256:([a-f0-9]{64})$/i);
    return match ? match[1].toLowerCase() : '';
  }

  async function hydrateLatestRelease(checksumCtrl) {
    try {
      const res = await fetch(`https://api.github.com/repos/${REPO_SLUG}/releases/latest`, {
        headers: { Accept: 'application/vnd.github+json' },
      });
      if (!res.ok) return;
      const release = await res.json();
      const tag = typeof release.tag_name === 'string' && release.tag_name ? release.tag_name : FALLBACK_VERSION;
      const assets = Array.isArray(release.assets) ? release.assets : [];

      const exeAsset = assets.find((a) => /^sentinel\.exe$/i.test(a.name || ''));
      const nsisAsset = assets.find((a) => /setup\.exe$/i.test(a.name || ''));
      const msiAsset = assets.find((a) => /\.msi$/i.test(a.name || ''));

      document.querySelectorAll('[data-release-tag]').forEach((el) => {
        el.textContent = tag;
      });

      const heroCtaLabel = document.querySelector('[data-hero-cta-label]');
      if (heroCtaLabel) heroCtaLabel.textContent = `Download Sentinel ${tag}`;

      if (isAllowedReleaseUrl(release.html_url)) {
        document.querySelectorAll('[data-release-notes-link]').forEach((el) => {
          el.setAttribute('href', release.html_url);
        });
      }

      if (exeAsset && isAllowedReleaseUrl(exeAsset.browser_download_url)) {
        document.querySelectorAll('[data-exe-link]').forEach((el) => {
          el.setAttribute('href', exeAsset.browser_download_url);
        });
        const sz = formatMb(exeAsset.size);
        const exeName = document.querySelector('[data-exe-name]');
        const exeMeta = document.querySelector('[data-exe-meta]');
        const heroPill = document.querySelector('[data-exe-size-pill]');
        if (exeName) exeName.textContent = exeAsset.name;
        if (exeMeta && sz) exeMeta.textContent = `${sz} · Run anywhere, zero install`;
        if (heroPill && sz) heroPill.textContent = `${sz} · Zero Background Daemon`;

        const hash = extractSha256(exeAsset);
        if (hash) {
          CHECKSUMS.exe = { file: exeAsset.name, sha256: hash };
        }
      }

      if (nsisAsset && isAllowedReleaseUrl(nsisAsset.browser_download_url)) {
        document.querySelectorAll('[data-nsis-link]').forEach((el) => {
          el.setAttribute('href', nsisAsset.browser_download_url);
        });
        const sz = formatMb(nsisAsset.size);
        const nsisName = document.querySelector('[data-nsis-name]');
        const nsisMeta = document.querySelector('[data-nsis-meta]');
        if (nsisName) nsisName.textContent = nsisAsset.name;
        if (nsisMeta && sz) nsisMeta.textContent = `${sz} · Start Menu & uninstaller`;

        const hash = extractSha256(nsisAsset);
        if (hash) {
          CHECKSUMS.nsis = { file: nsisAsset.name, sha256: hash };
        }
      }

      if (msiAsset && isAllowedReleaseUrl(msiAsset.browser_download_url)) {
        document.querySelectorAll('[data-msi-link]').forEach((el) => {
          el.setAttribute('href', msiAsset.browser_download_url);
        });
        const sz = formatMb(msiAsset.size);
        const msiName = document.querySelector('[data-msi-name]');
        const msiMeta = document.querySelector('[data-msi-meta]');
        if (msiName) msiName.textContent = msiAsset.name;
        if (msiMeta && sz) msiMeta.textContent = `${sz} · Enterprise MSI package`;

        const hash = extractSha256(msiAsset);
        if (hash) {
          CHECKSUMS.msi = { file: msiAsset.name, sha256: hash };
        }
      }

      if (checksumCtrl) {
        const activeSumTab = document.querySelector('.checksum-tab.is-active');
        checksumCtrl.selectKey(activeSumTab?.dataset.sumKey || 'exe');
      }
    } catch {
      // Retain static v0.1.0 fallback links & SHA-256 checksums
    }
  }

  document.addEventListener('DOMContentLoaded', () => {
    initNavbar();
    initScrollProgress();
    initSpotlightCards();
    initScrollReveals();
    initInteractiveConsole();
    const checksumCtrl = initChecksumVerifier();
    void hydrateLatestRelease(checksumCtrl);
  });

  window.addEventListener('sentinel:revealed', () => {
    runAllRefreshes();
  });
})();
