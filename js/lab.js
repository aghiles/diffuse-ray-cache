/*
  The live lab: drives the tracer workers through the four render modes,
  displays the frame buffer, records error against the reference image over
  time and draws the comparison chart.
*/
(function () {
  'use strict';

  var $ = function (id) { return document.getElementById(id); };
  var CM = DRC.CacheMode;
  var W = DRC.DEFAULT_CONFIG.width, H = DRC.DEFAULT_CONFIG.height;
  var TILE = 16;

  var MODES = {
    'batch':      { key: 'batch',      label: 'Batch, no cache',  color: '--series-1' },
    'batch-cache':{ key: 'batch-cache',label: 'Batch + cache',    color: '--series-2' },
    'live':       { key: 'live',       label: 'Live, no cache',   color: '--series-3' },
    'live-cache': { key: 'live-cache', label: 'Live + cache',     color: '--series-4' }
  };

  /* ------------------------------------------------------- Reference */

  var reference = null;      /* Float32Array of tonemapped RGB, or null */
  if (typeof DRC_REFERENCE !== 'undefined' && DRC_REFERENCE.width === W && DRC_REFERENCE.height === H) {
    try {
      var bin = atob(DRC_REFERENCE.data);
      var bytes = new Uint8Array(bin.length);
      for (var i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      var lin = new Float32Array(bytes.buffer);
      reference = new Float32Array(lin.length);
      for (var j = 0; j < lin.length; j++) reference[j] = DRC.tonemap(lin[j]);
    } catch (e) { reference = null; }
  }

  /* --------------------------------------------------------- Workers */

  /*
    A worker pool. When real workers cannot be created (file:// in most
    browsers) the jobs run on the main thread between frames instead.
  */
  function InlineWorker(config) {
    this.tracer = new DRC.Tracer(config);
    this.tracer.cache = config.useCache
      ? new DRC.RadianceCache({ cellSize: config.cellSize, normalPenalty: config.normalPenalty }) : null;
    this.onmessage = null;
    var self = this;
    setTimeout(function () { self.onmessage && self.onmessage({ data: { type: 'ready' } }); }, 0);
  }
  InlineWorker.prototype.postMessage = function (msg) {
    var self = this;
    if (msg.type === 'points') { if (self.tracer.cache) self.tracer.cache.addPoints(msg.points); return; }
    if (msg.type === 'job') {
      setTimeout(function () {
        var res = self.tracer.runJob(msg.job);
        res.type = 'result';
        self.onmessage && self.onmessage({ data: res });
      }, 0);
    }
  };
  InlineWorker.prototype.terminate = function () { this.onmessage = null; };

  var workerScript = (function () {
    var s = document.querySelector('script[src$="tracer.js"]');
    return s ? s.getAttribute('src') : 'js/tracer.js';
  })();
  var workersSupported = typeof Worker !== 'undefined' && location.protocol !== 'file:';

  /*
    Each worker keeps up to QUEUE_DEPTH jobs queued so it never idles while
    the main thread is busy drawing a frame.
  */
  var QUEUE_DEPTH = 2;
  function Pool(n, config, onReady) {
    this.workers = [];
    this.load = [];
    this.inflight = {};
    this.onResult = null;
    var self = this, ready = 0;
    for (var i = 0; i < n; i++) {
      var w;
      if (workersSupported) {
        try { w = new Worker(workerScript); } catch (e) { w = new InlineWorker(config); }
      } else {
        w = new InlineWorker(config);
      }
      (function (w, wi) {
        w.onmessage = function (ev) {
          var m = ev.data;
          if (m.type === 'ready') { ready++; if (ready === n) onReady(); }
          else if (m.type === 'result') {
            delete self.inflight[m.id];
            self.load[wi]--;
            self.onResult && self.onResult(m);
          }
        };
        w.onerror = function (e) { console.error('worker error', e.message || e); };
      })(w, i);
      this.workers.push(w);
      this.load.push(0);
      if (workersSupported && !(w instanceof InlineWorker)) w.postMessage({ type: 'init', config: config });
    }
  }
  /* Index of the least loaded worker with room in its queue, or -1. */
  Pool.prototype.freeWorker = function () {
    var best = -1, bestLoad = QUEUE_DEPTH;
    for (var i = 0; i < this.workers.length; i++) {
      if (this.load[i] < bestLoad) { bestLoad = this.load[i]; best = i; }
    }
    return best;
  };
  Pool.prototype.dispatch = function (job) {
    var wi = this.freeWorker();
    if (wi < 0) return false;
    this.inflight[job.id] = job;
    this.load[wi]++;
    this.workers[wi].postMessage({ type: 'job', job: job });
    return true;
  };
  Pool.prototype.broadcastPoints = function (points) {
    for (var i = 0; i < this.workers.length; i++) {
      this.workers[i].postMessage({ type: 'points', points: new Float32Array(points) });
    }
  };
  Pool.prototype.terminate = function () {
    for (var i = 0; i < this.workers.length; i++) this.workers[i].terminate();
    this.workers = []; this.load = [];
  };

  /* ------------------------------------------------------------- Run */

  function readSettings() {
    var mode = document.querySelector('input[name="mode"]:checked').value;
    var cache = document.querySelector('input[name="cache"]:checked').value === 'on';
    /* The cache parameters themselves stay at the production defaults. */
    var cfg = Object.assign({}, DRC.DEFAULT_CONFIG, {
      pixelSamples: parseInt($('pixel-samples').value, 10),
      shadingSamples: parseInt($('shading-samples').value, 10),
      shadingCost: parseInt($('shading-cost').value, 10)
    });
    var derived = DRC.derive(cfg);
    cfg.cacheOversampling = derived.cacheOversampling;
    cfg.useCache = cache;
    cfg.cellSize = 0.1;
    return { mode: mode, cache: cache, cfg: cfg, derived: derived,
      workers: parseInt($('workers').value, 10), key: mode + (cache ? '-cache' : '') };
  }

  function tilesFor(step) {
    var jobs = [];
    var ts = TILE * step;
    for (var y = 0; y < H; y += ts) for (var x = 0; x < W; x += ts) {
      jobs.push({ x0: x, y0: y, x1: Math.min(W, x + ts), y1: Math.min(H, y + ts) });
    }
    return jobs;
  }

  /* Build the list of passes for a mode. Each pass is a list of jobs. */
  function buildPasses(s) {
    var cfg = s.cfg, d = s.derived, passes = [];
    var readMode = s.cache ? CM.READ : CM.OFF;
    if (s.mode === 'batch') {
      if (s.cache) {
        passes.push({ name: 'Seed pass', state: 'seed', step: 1, preview: true, cacheMode: CM.SEED,
          cameraRays: 1, shadingSamples: d.seedShadingPerCameraRay, tiles: tilesFor(1) });
      }
      passes.push({ name: s.cache ? 'Final pass (read)' : 'Render', state: s.cache ? 'read' : 'render', step: 1,
        preview: false, cacheMode: readMode, cameraRays: cfg.pixelSamples,
        shadingSamples: d.shadingPerCameraRay, tiles: tilesFor(1) });
    } else {
      var coarse = [16, 8, 4];
      for (var i = 0; i < coarse.length; i++) {
        passes.push({ name: 'Progressive pass ' + coarse[i] + 'px', state: s.cache ? 'progressive' : 'render',
          step: coarse[i], preview: true, cacheMode: s.cache ? CM.PROGRESSIVE : CM.OFF, cameraRays: 1,
          shadingSamples: cfg.shadingSamples, tiles: tilesFor(coarse[i]) });
      }
      for (var sweep = 0; sweep < cfg.pixelSamples; sweep++) {
        passes.push({ name: 'Final pass, sample ' + (sweep + 1) + '/' + cfg.pixelSamples,
          state: s.cache ? 'read' : 'render', step: 1, preview: false, cacheMode: readMode, cameraRays: 1,
          shadingSamples: d.shadingPerCameraRay, tiles: tilesFor(1) });
      }
    }
    return passes;
  }

  function Run(settings) {
    this.s = settings;
    this.passes = buildPasses(settings);
    this.passIndex = -1;
    this.pass = null;
    this.queue = [];
    this.pending = 0;
    this.nextId = 1;
    this.sum = new Float32Array(3 * W * H);
    this.cnt = new Float32Array(W * H);
    this.preview = new Float32Array(3 * W * H);
    this.hasPreview = new Uint8Array(W * H);
    this.covL = new Float32Array(W * H);
    this.covH = new Float32Array(W * H);
    this.stats = DRC.newStats();
    this.cache = settings.cache
      ? new DRC.RadianceCache({ cellSize: settings.cfg.cellSize, normalPenalty: settings.cfg.normalPenalty }) : null;
    this.t0 = 0;
    this.elapsed = 0;
    this.samples = [];        /* [t, rmse] */
    this.milestones = {};
    this.done = false;
    this.seedTime = null;
    this.inflightRects = {};
  }

  Run.prototype.start = function (pool) {
    this.pool = pool;
    var self = this;
    pool.onResult = function (res) { self.onResult(res); };
    this.t0 = performance.now();
    this.nextPass();
  };

  Run.prototype.nextPass = function () {
    this.passIndex++;
    if (this.passIndex >= this.passes.length) { this.finish(); return; }
    this.pass = this.passes[this.passIndex];
    if (this.pass.cacheMode === CM.READ && this.seedTime === null && this.s.mode === 'batch') {
      this.seedTime = (performance.now() - this.t0) / 1000;
    }
    var p = this.pass;
    this.queue = p.tiles.map(function (t) { return t; });
    this.pump();
  };

  Run.prototype.pump = function () {
    if (this.done) return;
    var p = this.pass;
    while (this.queue.length && this.pool.freeWorker() >= 0) {
      var t = this.queue.shift();
      var id = this.nextId++;
      var job = { id: id, x0: t.x0, y0: t.y0, x1: t.x1, y1: t.y1, step: p.step, cameraRays: p.cameraRays,
        shadingSamples: p.shadingSamples, cacheMode: p.cacheMode,
        seed: (this.passIndex * 100003 + id * 7919 + 17) | 0 };
      this.inflightRects[id] = t;
      this.pending++;
      this.pool.dispatch(job);
    }
  };

  Run.prototype.onResult = function (res) {
    if (this.done) return;
    this.pending--;
    delete this.inflightRects[res.id];
    var st = this.stats, rs = res.stats;
    st.paths += rs.paths; st.rays += rs.rays; st.lookups += rs.lookups; st.hits += rs.hits;
    st.misses += rs.misses; st.written += rs.written; st.shaded += rs.shaded;
    if (res.points.length) {
      this.cache.addPoints(res.points);
      this.pool.broadcastPoints(res.points);
    }
    var p = this.pass, step = res.step, bw = res.bw;
    for (var by = 0; by < res.bh; by++) for (var bx = 0; bx < bw; bx++) {
      var bi = by * bw + bx, c = res.cnt[bi];
      if (c === 0) continue;
      var r = res.sum[3 * bi] / c, g = res.sum[3 * bi + 1] / c, b = res.sum[3 * bi + 2] / c;
      var x0 = res.x0 + bx * step, y0 = res.y0 + by * step;
      var x1 = Math.min(W, x0 + step), y1 = Math.min(H, y0 + step);
      for (var y = y0; y < y1; y++) for (var x = x0; x < x1; x++) {
        var pi = y * W + x;
        if (p.preview) {
          this.preview[3 * pi] = r; this.preview[3 * pi + 1] = g; this.preview[3 * pi + 2] = b;
          this.hasPreview[pi] = 1;
        } else {
          this.sum[3 * pi] += res.sum[3 * bi]; this.sum[3 * pi + 1] += res.sum[3 * bi + 1];
          this.sum[3 * pi + 2] += res.sum[3 * bi + 2]; this.cnt[pi] += c;
          this.covL[pi] += res.cov[2 * bi]; this.covH[pi] += res.cov[2 * bi + 1];
        }
      }
    }
    if (this.queue.length) this.pump();
    else if (this.pending === 0) this.nextPass();
  };

  Run.prototype.finish = function () {
    this.done = true;
    this.elapsed = (performance.now() - this.t0) / 1000;
    this.recordSample(true);
  };

  Run.prototype.displayValue = function (pi, out) {
    var c = this.cnt[pi];
    if (c > 0) { out[0] = this.sum[3 * pi] / c; out[1] = this.sum[3 * pi + 1] / c; out[2] = this.sum[3 * pi + 2] / c; }
    else if (this.hasPreview[pi]) { out[0] = this.preview[3 * pi]; out[1] = this.preview[3 * pi + 1]; out[2] = this.preview[3 * pi + 2]; }
    else { out[0] = out[1] = out[2] = 0; }
  };

  Run.prototype.rmse = function () {
    if (!reference) return NaN;
    var acc = 0, v = [0, 0, 0], n = W * H;
    for (var pi = 0; pi < n; pi++) {
      this.displayValue(pi, v);
      for (var c = 0; c < 3; c++) {
        var d = DRC.tonemap(v[c]) - reference[3 * pi + c];
        acc += d * d;
      }
    }
    return Math.sqrt(acc / (3 * n));
  };

  Run.prototype.recordSample = function (force) {
    var t = this.done ? this.elapsed : (performance.now() - this.t0) / 1000;
    var last = this.samples.length ? this.samples[this.samples.length - 1][0] : -1;
    if (!force && t - last < 0.05) return;
    var e = this.rmse();
    this.samples.push([t, e]);
    var ths = [0.1, 0.05, 0.025];
    for (var i = 0; i < ths.length; i++) {
      if (e <= ths[i] && this.milestones[ths[i]] === undefined) this.milestones[ths[i]] = t;
    }
    this.lastRmse = e;
  };

  /* ---------------------------------------------------------- Display */

  var canvas = $('lab-canvas'), ctx = canvas.getContext('2d');
  canvas.width = W; canvas.height = H;
  var imageData = ctx.createImageData(W, H);
  var sceneTracer = new DRC.Tracer(DRC.DEFAULT_CONFIG);
  sceneTracer.stats = DRC.newStats();
  var probeHit = sceneTracer.hits[0];

  function cssColor(name) { return getComputedStyle(document.documentElement).getPropertyValue(name).trim(); }

  function hexToRgb(hex) {
    hex = hex.replace('#', '');
    if (hex.length === 3) hex = hex.split('').map(function (c) { return c + c; }).join('');
    var n = parseInt(hex, 16);
    return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
  }

  function draw(run) {
    var view = document.querySelector('input[name="view"]:checked').value;
    var data = imageData.data, v = [0, 0, 0];
    var accent = hexToRgb(cssColor('--radiance'));
    var dim = view === 'points' ? 0.35 : 1;
    for (var pi = 0; pi < W * H; pi++) {
      var o = 4 * pi;
      if (!run) { data[o] = data[o + 1] = data[o + 2] = 0; data[o + 3] = 255; continue; }
      if (view === 'coverage') {
        var l = run.covL[pi], f = l > 0 ? run.covH[pi] / l : -1;
        if (f < 0) { data[o] = data[o + 1] = data[o + 2] = 18; }
        else {
          /* single-hue ramp: dark grey (0) to radiance (1) */
          data[o] = Math.round(40 + f * (accent[0] - 40));
          data[o + 1] = Math.round(40 + f * (accent[1] - 40));
          data[o + 2] = Math.round(40 + f * (accent[2] - 40));
        }
      } else {
        run.displayValue(pi, v);
        data[o] = Math.round(255 * dim * DRC.tonemap(v[0]));
        data[o + 1] = Math.round(255 * dim * DRC.tonemap(v[1]));
        data[o + 2] = Math.round(255 * dim * DRC.tonemap(v[2]));
      }
      data[o + 3] = 255;
    }
    ctx.putImageData(imageData, 0, 0);
    if (!run) return;

    if (view === 'points' && run.cache && run.cache.count) {
      drawPoints(run.cache);
    }
    /* Buckets in flight. */
    if (!run.done) {
      ctx.strokeStyle = 'rgba(255,255,255,0.85)';
      ctx.lineWidth = 1;
      for (var id in run.inflightRects) {
        var t = run.inflightRects[id];
        ctx.strokeRect(t.x0 + 0.5, t.y0 + 0.5, t.x1 - t.x0 - 1, t.y1 - t.y0 - 1);
      }
    }
  }

  function drawPoints(cache) {
    var cam = DRC.CAMERA, n = cache.count, P = cache.P, L = cache.L;
    var maxDraw = 60000, stride = n > maxDraw ? Math.ceil(n / maxDraw) : 1;
    for (var i = 0; i < n; i += stride) {
      var x = P[3 * i], y = P[3 * i + 1], z = P[3 * i + 2];
      var pr = DRC.project(x, y, z, W, H);
      if (!pr || pr[0] < 0 || pr[1] < 0 || pr[0] >= W || pr[1] >= H) continue;
      /* Occlusion: is the point the first thing the camera sees there? */
      var dx = x - cam.pos[0], dy = y - cam.pos[1], dz = z - cam.pos[2];
      var d = Math.sqrt(dx * dx + dy * dy + dz * dz);
      if (sceneTracer.intersect(cam.pos[0], cam.pos[1], cam.pos[2], dx / d, dy / d, dz / d, 1e30, probeHit, true) && probeHit.t < d - 0.01) continue;
      var r = Math.round(255 * DRC.tonemap(L[3 * i])), g = Math.round(255 * DRC.tonemap(L[3 * i + 1])), b = Math.round(255 * DRC.tonemap(L[3 * i + 2]));
      ctx.fillStyle = 'rgb(' + r + ',' + g + ',' + b + ')';
      ctx.fillRect(Math.floor(pr[0]), Math.floor(pr[1]), 1, 1);
    }
  }

  function fmtNum(n) {
    if (n >= 1e9) return (n / 1e9).toFixed(2) + ' G';
    if (n >= 1e6) return (n / 1e6).toFixed(2) + ' M';
    if (n >= 1e3) return (n / 1e3).toFixed(1) + ' k';
    return String(Math.round(n));
  }

  function updateStats(run) {
    var t = run ? (run.done ? run.elapsed : (performance.now() - run.t0) / 1000) : 0;
    $('st-time').textContent = t.toFixed(2);
    $('st-paths').textContent = run ? fmtNum(run.stats.paths / Math.max(t, 1e-3)) : '0';
    $('st-rays').textContent = run ? (run.stats.rays / Math.max(t, 1e-3) / 1e6).toFixed(2) : '0';
    $('st-total-rays').textContent = run ? fmtNum(run.stats.rays) : '0';
    $('st-shaded').textContent = run ? fmtNum(run.stats.shaded) : '0';
    $('st-points').textContent = run && run.cache ? fmtNum(run.cache.count) : '—';
    var lk = run ? run.stats.lookups : 0;
    $('st-hit').textContent = lk ? (100 * run.stats.hits / lk).toFixed(1) + ' %' : '—';
    $('st-rmse').textContent = run && isFinite(run.lastRmse) ? run.lastRmse.toFixed(4) : (reference ? '—' : 'n/a');
    var pill = $('phase');
    if (!run) { pill.textContent = 'Idle'; pill.dataset.state = 'idle'; }
    else if (run.done) { pill.textContent = 'Done in ' + run.elapsed.toFixed(2) + ' s'; pill.dataset.state = 'done'; }
    else if (!run.pass) { pill.textContent = 'Starting workers'; pill.dataset.state = 'idle'; }
    else { pill.textContent = run.pass.name; pill.dataset.state = run.pass.state; }
    $('phase-mode').textContent = run ? MODES[run.s.key].label : '';
  }

  /* ------------------------------------------------------------ Chart */

  var chart = $('chart'), cctx = chart.getContext('2d');
  var tip = $('chart-tip');
  var results = {};     /* key -> finished or running Run */
  var hoverT = null;

  function chartLayout() {
    var dpr = window.devicePixelRatio || 1;
    var cw = chart.clientWidth, ch = chart.clientHeight;
    if (chart.width !== Math.round(cw * dpr) || chart.height !== Math.round(ch * dpr)) {
      chart.width = Math.round(cw * dpr); chart.height = Math.round(ch * dpr);
    }
    cctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    return { w: cw, h: ch, left: 52, right: 110, top: 16, bottom: 34 };
  }

  var YMIN = 0.01, YMAX = 1.0;
  function yOf(e, L) {
    var v = Math.max(YMIN, Math.min(YMAX, e));
    var f = (Math.log(v) - Math.log(YMIN)) / (Math.log(YMAX) - Math.log(YMIN));
    return L.top + (1 - f) * (L.h - L.top - L.bottom);
  }

  function drawChart() {
    var L = chartLayout();
    var fg = cssColor('--fg'), muted = cssColor('--muted'), line = cssColor('--line');
    cctx.clearRect(0, 0, L.w, L.h);
    var keys = Object.keys(results);
    var tmax = 0.5;
    keys.forEach(function (k) {
      var r = results[k];
      if (r.samples.length) tmax = Math.max(tmax, r.samples[r.samples.length - 1][0]);
    });
    tmax = Math.ceil(tmax * 1.05 * 2) / 2;
    var plotW = L.w - L.left - L.right;
    function xOf(t) { return L.left + t / tmax * plotW; }

    cctx.font = '11px ' + cssColor('--mono');
    cctx.fillStyle = muted;
    cctx.strokeStyle = line;
    cctx.lineWidth = 1;
    /* Y grid (log). */
    var yt = [0.01, 0.02, 0.05, 0.1, 0.2, 0.5, 1];
    cctx.textAlign = 'right'; cctx.textBaseline = 'middle';
    yt.forEach(function (v) {
      var y = Math.round(yOf(v, L)) + 0.5;
      cctx.beginPath(); cctx.moveTo(L.left, y); cctx.lineTo(L.w - L.right, y); cctx.stroke();
      cctx.fillText(v.toFixed(2), L.left - 8, y);
    });
    /* X ticks. */
    cctx.textAlign = 'center'; cctx.textBaseline = 'top';
    var stepT = tmax <= 5 ? 0.5 : tmax <= 12 ? 1 : tmax <= 30 ? 5 : 10;
    for (var t = 0; t <= tmax + 1e-6; t += stepT) {
      var x = Math.round(xOf(t)) + 0.5;
      cctx.beginPath(); cctx.moveTo(x, L.h - L.bottom); cctx.lineTo(x, L.h - L.bottom + 4); cctx.stroke();
      cctx.fillText(t.toFixed(stepT < 1 ? 1 : 0) + ' s', x, L.h - L.bottom + 7);
    }
    cctx.textAlign = 'left';
    cctx.fillText('RMSE vs reference, display space (log)', L.left, 0);

    if (!reference) {
      cctx.textAlign = 'center'; cctx.textBaseline = 'middle'; cctx.fillStyle = fg;
      cctx.fillText('Reference image not loaded: no error curve.', L.left + plotW / 2, L.h / 2);
      return;
    }

    /* Series. */
    var labelYs = [];
    Object.keys(MODES).forEach(function (k) {
      var r = results[k];
      if (!r || r.samples.length < 1) return;
      var col = cssColor(MODES[k].color);
      cctx.strokeStyle = col; cctx.lineWidth = 2; cctx.lineJoin = 'round';
      cctx.beginPath();
      r.samples.forEach(function (s, i) {
        var x = xOf(s[0]), y = yOf(s[1], L);
        if (i === 0) cctx.moveTo(x, y); else cctx.lineTo(x, y);
      });
      cctx.stroke();
      var last = r.samples[r.samples.length - 1];
      var lx = xOf(last[0]), ly = yOf(last[1], L);
      cctx.fillStyle = col;
      cctx.beginPath(); cctx.arc(lx, ly, r.done ? 4 : 3, 0, Math.PI * 2); cctx.fill();
      if (!r.done) {
        cctx.strokeStyle = cssColor('--surface'); cctx.lineWidth = 2;
        cctx.beginPath(); cctx.arc(lx, ly, 3, 0, Math.PI * 2); cctx.stroke();
      }
      /* Direct label, nudged to avoid collisions. */
      var ty = ly;
      labelYs.forEach(function (o) { if (Math.abs(o - ty) < 13) ty = o + 13; });
      labelYs.push(ty);
      cctx.fillStyle = fg; cctx.textAlign = 'left'; cctx.textBaseline = 'middle';
      cctx.fillText(MODES[k].label, L.w - L.right + 8, ty);
      /* Batch seed boundary. */
      if (r.seedTime !== null && r.seedTime !== undefined) {
        cctx.strokeStyle = col; cctx.lineWidth = 1; cctx.setLineDash([3, 3]);
        var sx = Math.round(xOf(r.seedTime)) + 0.5;
        cctx.beginPath(); cctx.moveTo(sx, L.top); cctx.lineTo(sx, L.h - L.bottom); cctx.stroke();
        cctx.setLineDash([]);
      }
    });

    /* Hover crosshair. */
    if (hoverT !== null && hoverT >= 0 && hoverT <= tmax) {
      var hx = Math.round(xOf(hoverT)) + 0.5;
      cctx.strokeStyle = muted; cctx.lineWidth = 1; cctx.setLineDash([2, 3]);
      cctx.beginPath(); cctx.moveTo(hx, L.top); cctx.lineTo(hx, L.h - L.bottom); cctx.stroke();
      cctx.setLineDash([]);
      var rows = [];
      Object.keys(MODES).forEach(function (k) {
        var r = results[k];
        if (!r || !r.samples.length) return;
        var s = r.samples, best = null;
        for (var i = 0; i < s.length; i++) { if (s[i][0] <= hoverT) best = s[i]; }
        if (!best) return;
        rows.push('<div><span class="sw" style="background:' + cssColor(MODES[k].color) + '"></span>' +
          MODES[k].label + ': ' + best[1].toFixed(4) + '</div>');
        cctx.fillStyle = cssColor(MODES[k].color);
        cctx.beginPath(); cctx.arc(xOf(best[0]), yOf(best[1], L), 4, 0, Math.PI * 2); cctx.fill();
      });
      if (rows.length) {
        tip.innerHTML = '<div>t = ' + hoverT.toFixed(2) + ' s</div>' + rows.join('');
        tip.hidden = false;
        var left = hx + 12;
        if (left + tip.offsetWidth > L.w) left = hx - 12 - tip.offsetWidth;
        tip.style.left = left + 'px'; tip.style.top = (L.top + 4) + 'px';
      } else tip.hidden = true;
    } else tip.hidden = true;
    chart._tmax = tmax; chart._L = L;
  }

  chart.addEventListener('mousemove', function (ev) {
    var L = chart._L; if (!L) return;
    var rect = chart.getBoundingClientRect();
    var x = ev.clientX - rect.left;
    hoverT = (x - L.left) / (L.w - L.left - L.right) * chart._tmax;
    drawChart();
  });
  chart.addEventListener('mouseleave', function () { hoverT = null; drawChart(); });

  function updateTable() {
    var tb = $('results-body');
    var rows = [];
    Object.keys(MODES).forEach(function (k) {
      var r = results[k];
      if (!r) return;
      var m = r.milestones;
      function ms(th) { return m[th] !== undefined ? m[th].toFixed(2) + ' s' : (r.done ? 'not reached' : '…'); }
      var lk = r.stats.lookups;
      rows.push('<tr><td><span class="sw" style="display:inline-block;width:10px;height:10px;border-radius:2px;margin-right:.4rem;vertical-align:middle;background:' +
        cssColor(MODES[k].color) + '"></span>' + MODES[k].label + '</td>' +
        '<td class="num">' + (r.done ? r.elapsed.toFixed(2) + ' s' : 'running') + '</td>' +
        '<td class="num">' + (r.seedTime != null ? r.seedTime.toFixed(2) + ' s' : '—') + '</td>' +
        '<td class="num">' + ms(0.05) + '</td><td class="num">' + ms(0.025) + '</td>' +
        '<td class="num">' + (isFinite(r.lastRmse) ? r.lastRmse.toFixed(4) : '—') + '</td>' +
        '<td class="num">' + fmtNum(r.stats.rays) + '</td>' +
        '<td class="num">' + fmtNum(r.stats.shaded) + '</td>' +
        '<td class="num">' + (r.cache ? fmtNum(r.cache.count) : '—') + '</td>' +
        '<td class="num">' + (lk ? (100 * r.stats.hits / lk).toFixed(1) + ' %' : '—') + '</td></tr>');
    });
    tb.innerHTML = rows.length ? rows.join('') : '<tr><td colspan="10" style="color:var(--muted)">No runs yet. Press Run.</td></tr>';
  }

  /* ---------------------------------------------------------- Control */

  var current = null, pool = null, queueOfModes = [], rafId = 0;

  function frame() {
    if (current) {
      if (!current.done) current.recordSample(false);
      draw(current);
      updateStats(current);
      drawChart();
      if (current.done) {
        updateTable();
        current = null;
        if (pool) { pool.terminate(); pool = null; }
        setButtons(false);
        rafId = 0;
        if (queueOfModes.length) startRun(queueOfModes.shift());
        return;
      }
      rafId = requestAnimationFrame(frame);
      return;
    }
    rafId = 0;
  }

  function setButtons(running) {
    $('run').disabled = running; $('run-all').disabled = running; $('stop').disabled = !running;
  }

  function startRun(forced) {
    var s = readSettings();
    if (forced) {
      s.mode = forced.mode; s.cache = forced.cache; s.key = forced.key; s.cfg.useCache = forced.cache;
      document.querySelector('input[name="mode"][value="' + s.mode + '"]').checked = true;
      document.querySelector('input[name="cache"][value="' + (s.cache ? 'on' : 'off') + '"]').checked = true;
    }
    setButtons(true);
    var run = new Run(s);
    results[s.key] = run;
    current = run;
    updateStats(run);
    pool = new Pool(s.workers, s.cfg, function () {
      run.start(pool);
      if (!rafId) rafId = requestAnimationFrame(frame);
    });
  }

  function stopRun() {
    queueOfModes = [];
    if (!current) return;
    current.done = true;
    current.elapsed = (performance.now() - current.t0) / 1000;
    current.recordSample(true);
  }

  $('run').addEventListener('click', function () { startRun(null); });
  $('stop').addEventListener('click', stopRun);
  $('run-all').addEventListener('click', function () {
    queueOfModes = [
      { mode: 'batch', cache: false, key: 'batch' },
      { mode: 'batch', cache: true, key: 'batch-cache' },
      { mode: 'live', cache: false, key: 'live' },
      { mode: 'live', cache: true, key: 'live-cache' }
    ];
    startRun(queueOfModes.shift());
  });
  $('clear').addEventListener('click', function () {
    if (current) return;
    results = {}; drawChart(); updateTable(); draw(null); updateStats(null);
  });

  function refreshDerived() {
    var s = readSettings();
    var d = s.derived;
    $('derived').innerHTML =
      'Final pass: <b>' + s.cfg.pixelSamples + '</b> camera rays/pixel × <b>' + d.shadingPerCameraRay + '</b> first-hit branches<br>' +
      'Seed pass: 1 camera ray/pixel × <b>' + d.seedShadingPerCameraRay + '</b> branch, cache bounce ×<b>' + s.cfg.cacheOversampling + '</b><br>' +
      'Live passes: 1 camera ray per block × <b>' + s.cfg.shadingSamples + '</b> branches';
  }
  var inputs = document.querySelectorAll('#lab-controls input, #lab-controls select');
  for (var ii = 0; ii < inputs.length; ii++) inputs[ii].addEventListener('change', function () {
    refreshDerived();
    if (current) return;   /* the frame loop owns the display while a run is live */
    /* Idle: show the last finished run of the selected mode, stats included. */
    var r = results[readSettings().key] || null;
    draw(r);
    updateStats(r);
  });
  var viewInputs = document.querySelectorAll('input[name="view"]');
  for (var vi = 0; vi < viewInputs.length; vi++) viewInputs[vi].addEventListener('change', function () {
    var r = current || results[readSettings().key] || null;
    draw(r);
  });

  /* Workers selector. */
  (function () {
    var hw = navigator.hardwareConcurrency || 4;
    var sel = $('workers'), def = Math.max(1, Math.min(8, hw - 1));
    for (var n = 1; n <= Math.max(hw, 2); n++) {
      var o = document.createElement('option'); o.value = n; o.textContent = n + (n === hw ? ' (all cores)' : '');
      if (n === def) o.selected = true;
      sel.appendChild(o);
    }
    if (!workersSupported) {
      $('worker-note').textContent = 'Web Workers are unavailable on file:// pages; rendering runs on the main thread. Serve the folder over HTTP for full speed.';
      $('worker-note').hidden = false;
    }
  })();

  window.addEventListener('resize', function () { drawChart(); });
  var mq = window.matchMedia('(prefers-color-scheme: dark)');
  if (mq.addEventListener) mq.addEventListener('change', function () { drawChart(); draw(current); });

  refreshDerived();
  draw(null);
  updateStats(null);
  drawChart();
  updateTable();
  setButtons(false);
  if (!reference) { $('ref-note').hidden = false; }
})();
