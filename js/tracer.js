/*
  Diffuse ray cache lab: Cornell box path tracer with a radiance cache.

  Plain JavaScript, no dependencies. The same file runs in three places:
  - in the page, as a script, for scene access (cache point overlay);
  - in a Web Worker, as the render engine;
  - in node, for the offline reference image (tools/make_reference.js).

  The tracer is a miniature of the production mechanism:
  - camera rays split into "shading samples" at the first hit;
  - diffuse bounce rays may READ the cache (depth >= 1) or WRITE a point;
  - a path writes at most once; everything below the written point feeds it;
  - seed mode (batch prepass): write always, read never;
  - progressive mode (live passes): read when the cache has points, write a
    random fraction of candidates (always while the cache is empty);
  - read mode (final pass): read only.
*/
(function (root) {
  'use strict';

  var CacheMode = { OFF: 0, SEED: 1, PROGRESSIVE: 2, READ: 3 };

  /* ---------------------------------------------------------------- RNG */

  function RNG(seed) { this.s = (seed | 0) || 0x9e3779b9; }
  RNG.prototype.next = function () {
    var t = (this.s = (this.s + 0x6D2B79F5) | 0);
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };

  /* -------------------------------------------------------------- Scene */

  var MATERIALS = {
    white: { albedo: [0.725, 0.71, 0.68], emission: null },
    red:   { albedo: [0.63, 0.065, 0.05], emission: null },
    green: { albedo: [0.14, 0.45, 0.091], emission: null },
    light: { albedo: [0.0, 0.0, 0.0], emission: [17.0, 12.0, 4.0] },
    mirror:{ albedo: [0.9, 0.9, 0.9], emission: null, mirror: true },
    /* Checkerboard front wall: 0.5 m squares, so the mirror's reflection has structure. */
    checker: { albedo: [0.5, 0.5, 0.5], albedo2: [0.12, 0.12, 0.12], emission: null, checker: true }
  };

  function normalize3(v) {
    var l = Math.sqrt(v[0] * v[0] + v[1] * v[1] + v[2] * v[2]);
    return [v[0] / l, v[1] / l, v[2] / l];
  }
  function cross3(a, b) {
    return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
  }

  /*
    A quad is p0 + u*e1 + v*e2, u,v in [0,1]. The normal is oriented so that
    it points toward `toward` (walls face the room) or away from it (box
    faces point outward).
  */
  function makeQuad(p0, e1, e2, mat, toward, away) {
    var n = normalize3(cross3(e1, e2));
    var ref = toward || away;
    var d = (ref[0] - p0[0]) * n[0] + (ref[1] - p0[1]) * n[1] + (ref[2] - p0[2]) * n[2];
    if ((toward && d < 0) || (away && d > 0)) n = [-n[0], -n[1], -n[2]];
    var l1 = e1[0] * e1[0] + e1[1] * e1[1] + e1[2] * e1[2];
    var l2 = e2[0] * e2[0] + e2[1] * e2[1] + e2[2] * e2[2];
    var area = Math.sqrt(l1 * l2 - Math.pow(e1[0] * e2[0] + e1[1] * e2[1] + e1[2] * e2[2], 2));
    return { p0: p0, e1: e1, e2: e2, n: n, inv1: 1 / l1, inv2: 1 / l2, area: area, mat: mat };
  }

  function makeBox(corners, height, mat) {
    var cx = 0, cz = 0, i;
    for (i = 0; i < 4; i++) { cx += corners[i][0] / 4; cz += corners[i][1] / 4; }
    var center = [cx, height / 2, cz];
    var quads = [];
    for (i = 0; i < 4; i++) {
      var a = corners[i], b = corners[(i + 1) % 4];
      quads.push(makeQuad([a[0], 0, a[1]], [b[0] - a[0], 0, b[1] - a[1]], [0, height, 0], mat, null, center));
    }
    var c0 = corners[0], c1 = corners[1], c3 = corners[3];
    quads.push(makeQuad([c0[0], height, c0[1]], [c1[0] - c0[0], 0, c1[1] - c0[1]], [c3[0] - c0[0], 0, c3[1] - c0[1]], mat, null, center));
    return quads;
  }

  /*
    The classic Cornell box, rescaled to a 2 x 2 x 2 room: x in [-1,1],
    y in [0,2], z in [-1,1]. The camera looks down -z from the open +z side.
  */
  function buildScene() {
    var room = [0, 1, 0];
    var quads = [
      makeQuad([-1, 0, 1], [2, 0, 0], [0, 0, -2], MATERIALS.white, room),   // floor
      makeQuad([-1, 2, 1], [2, 0, 0], [0, 0, -2], MATERIALS.white, room),   // ceiling
      makeQuad([-1, 0, -1], [2, 0, 0], [0, 2, 0], MATERIALS.white, room),   // back wall
      makeQuad([-1, 0, 1], [0, 0, -2], [0, 2, 0], MATERIALS.red, room),     // left wall
      makeQuad([1, 0, 1], [0, 0, -2], [0, 2, 0], MATERIALS.green, room)     // right wall
    ];
    /*
      A front wall that camera rays ignore. Without it the mirror box would
      reflect the void behind the camera; with it, the mirror reflects a room.
      Bounce rays and shadow rays see it like any other wall. It carries a checkerboard
      so the reflection reads as a reflection.
    */
    var front = makeQuad([-1, 0, 1], [2, 0, 0], [0, 2, 0], MATERIALS.checker, room);
    front.cameraInvisible = true;
    quads.push(front);
    var light = makeQuad([-0.235, 1.999, 0.19], [0.47, 0, 0], [0, 0, -0.38], MATERIALS.light, room);
    quads.push(light);
    quads = quads.concat(makeBox(
      [[0.531, 0.767], [0.704, 0.195], [0.135, 0.027], [-0.045, 0.592]], 0.594, MATERIALS.white));
    /* The tall box is a perfect mirror, to show how specular paths interact with the cache. */
    quads = quads.concat(makeBox(
      [[-0.524, 0.116], [0.045, -0.059], [-0.131, -0.631], [-0.701, -0.452]], 1.189, MATERIALS.mirror));
    return { quads: quads, light: light };
  }

  var SCENE = buildScene();

  var CAMERA = {
    pos: [0, 1, 3.9],
    tanHalf: 1 / 2.9      /* the room opening fills the frame */
  };

  /* --------------------------------------------------------- Intersection */

  var EPS = 1e-4;

  /* Scratch hit record. One per tracer; never retained across calls. */
  function Hit() {
    this.t = 0; this.quad = null;
    this.px = 0; this.py = 0; this.pz = 0;
    this.nx = 0; this.ny = 0; this.nz = 0;
    this.front = true;
  }

  function Tracer(config) {
    this.config = config || {};
    this.rng = new RNG(1);
    this.cache = null;
    this.cacheMode = CacheMode.OFF;
    this.pending = null;       /* points written during the current job */
    this.stats = null;
    /*
      One scratch hit record, colour and direction per path depth; depth 0 is
      the camera hit. They must not be shared across depths: radiance() is
      recursive and a child's scratch would otherwise leak into its parent.
    */
    this.hits = []; this.tmps = []; this.dirs = [];
    for (var i = 0; i < 40; i++) { this.hits.push(new Hit()); this.tmps.push([0, 0, 0]); this.dirs.push([0, 0, 0]); }
    this.quads = SCENE.quads;
    this.light = SCENE.light;
  }

  /* Nearest quad along the ray. Returns false on a miss. */
  Tracer.prototype.intersect = function (ox, oy, oz, dx, dy, dz, tmax, hit, isCamera) {
    this.stats.rays++;
    return this.intersectNoStats(ox, oy, oz, dx, dy, dz, tmax, hit, isCamera);
  };

  Tracer.prototype.intersectNoStats = function (ox, oy, oz, dx, dy, dz, tmax, hit, isCamera) {
    var quads = this.quads, best = tmax, bq = null, i, q;
    for (i = 0; i < quads.length; i++) {
      q = quads[i];
      if (isCamera && q.cameraInvisible) continue;
      var n = q.n;
      var denom = dx * n[0] + dy * n[1] + dz * n[2];
      if (denom > -1e-9 && denom < 1e-9) continue;
      var p0 = q.p0;
      var t = ((p0[0] - ox) * n[0] + (p0[1] - oy) * n[1] + (p0[2] - oz) * n[2]) / denom;
      if (t < EPS || t >= best) continue;
      var qx = ox + t * dx - p0[0], qy = oy + t * dy - p0[1], qz = oz + t * dz - p0[2];
      var e1 = q.e1;
      var u = (qx * e1[0] + qy * e1[1] + qz * e1[2]) * q.inv1;
      if (u < 0 || u > 1) continue;
      var e2 = q.e2;
      var v = (qx * e2[0] + qy * e2[1] + qz * e2[2]) * q.inv2;
      if (v < 0 || v > 1) continue;
      best = t; bq = q;
    }
    if (!bq) return false;
    hit.t = best; hit.quad = bq;
    hit.px = ox + best * dx; hit.py = oy + best * dy; hit.pz = oz + best * dz;
    var nn = bq.n;
    var facing = dx * nn[0] + dy * nn[1] + dz * nn[2];
    hit.front = facing < 0;
    /* Shade with the normal of the side we are looking at. */
    if (hit.front) { hit.nx = nn[0]; hit.ny = nn[1]; hit.nz = nn[2]; }
    else { hit.nx = -nn[0]; hit.ny = -nn[1]; hit.nz = -nn[2]; }
    return true;
  };

  Tracer.prototype.occluded = function (ox, oy, oz, dx, dy, dz, tmax) {
    this.stats.rays++;
    var quads = this.quads, i, q;
    for (i = 0; i < quads.length; i++) {
      q = quads[i];
      if (q === this.light) continue;
      var n = q.n;
      var denom = dx * n[0] + dy * n[1] + dz * n[2];
      if (denom > -1e-9 && denom < 1e-9) continue;
      var p0 = q.p0;
      var t = ((p0[0] - ox) * n[0] + (p0[1] - oy) * n[1] + (p0[2] - oz) * n[2]) / denom;
      if (t < EPS || t >= tmax) continue;
      var qx = ox + t * dx - p0[0], qy = oy + t * dy - p0[1], qz = oz + t * dz - p0[2];
      var e1 = q.e1;
      var u = (qx * e1[0] + qy * e1[1] + qz * e1[2]) * q.inv1;
      if (u < 0 || u > 1) continue;
      var e2 = q.e2;
      var v = (qx * e2[0] + qy * e2[1] + qz * e2[2]) * q.inv2;
      if (v < 0 || v > 1) continue;
      return true;
    }
    return false;
  };

  /* ------------------------------------------------------------ Shading */

  /*
    A shader call. The toy has nothing to compute, so this burns a
    configurable amount of work instead: `shadingCost` scene intersections of
    a fixed ray. In production a shader call (OSL network, textures, light
    sampling over many lights) costs tens of ray casts; a cache hit saves it.
    Called once per shaded hit, never for a hit served by the cache.
  */
  Tracer.prototype.shade = function () {
    this.stats.shaded++;
    var n = this.config.shadingCost | 0;
    if (n <= 0) return;
    var scratch = this.hits[this.hits.length - 1];
    for (var i = 0; i < n; i++) {
      this.intersectNoStats(0.1, 1.2, 3.0, 0.21, -0.3, -0.93, 1e30, scratch, false);
    }
  };

  /* Surface albedo at a hit (the checkerboard is the only textured material). */
  function albedoAt(hit) {
    var mat = hit.quad.mat;
    if (!mat.checker) return mat.albedo;
    var c = (Math.floor(hit.px * 2 + 100) + Math.floor(hit.py * 2 + 100)) & 1;
    return c ? mat.albedo : mat.albedo2;
  }

  /*
    Direct lighting with one uniform area-light sample. Returns the
    outgoing radiance contribution (albedo/pi already applied) into `out`.
  */
  Tracer.prototype.direct = function (hit, out) {
    var L = this.light, rng = this.rng;
    var u = rng.next(), v = rng.next();
    var lx = L.p0[0] + u * L.e1[0] + v * L.e2[0];
    var ly = L.p0[1] + u * L.e1[1] + v * L.e2[1];
    var lz = L.p0[2] + u * L.e1[2] + v * L.e2[2];
    var wx = lx - hit.px, wy = ly - hit.py, wz = lz - hit.pz;
    var d2 = wx * wx + wy * wy + wz * wz;
    var d = Math.sqrt(d2);
    wx /= d; wy /= d; wz /= d;
    var cosS = wx * hit.nx + wy * hit.ny + wz * hit.nz;
    var cosL = -(wx * L.n[0] + wy * L.n[1] + wz * L.n[2]);
    if (cosS <= 0 || cosL <= 0) return;
    if (this.occluded(hit.px, hit.py, hit.pz, wx, wy, wz, d - EPS)) return;
    var g = cosS * cosL / d2 * L.area / Math.PI;
    var a = albedoAt(hit), e = L.mat.emission;
    out[0] += a[0] * e[0] * g;
    out[1] += a[1] * e[1] * g;
    out[2] += a[2] * e[2] * g;
  };

  /* Cosine-weighted direction around the hit normal, written to `dir`. */
  Tracer.prototype.sampleDiffuse = function (hit, dir) {
    var rng = this.rng;
    var r1 = 2 * Math.PI * rng.next(), r2 = rng.next(), r2s = Math.sqrt(r2);
    var nx = hit.nx, ny = hit.ny, nz = hit.nz;
    var ux, uy, uz;
    if (Math.abs(nx) > 0.1) { ux = 0; uy = 1; uz = 0; } else { ux = 1; uy = 0; uz = 0; }
    /* u = normalize(cross(up, n)) */
    var tx = uy * nz - uz * ny, ty = uz * nx - ux * nz, tz = ux * ny - uy * nx;
    var tl = Math.sqrt(tx * tx + ty * ty + tz * tz);
    tx /= tl; ty /= tl; tz /= tl;
    /* v = cross(n, u) */
    var vx = ny * tz - nz * ty, vy = nz * tx - nx * tz, vz = nx * ty - ny * tx;
    var c = Math.cos(r1) * r2s, s = Math.sin(r1) * r2s, z = Math.sqrt(1 - r2);
    dir[0] = tx * c + vx * s + nx * z;
    dir[1] = ty * c + vy * s + ny * z;
    dir[2] = tz * c + vz * s + nz * z;
  };

  /*
    Incoming radiance along a bounce ray of the given depth (>= 1).

    `width` and `spread` describe the ray footprint: the footprint radius at
    distance t is width + t*spread. The cache search radius derives from it.
    `ancestorCached` is true when a point up the path already wrote to the
    cache: a path writes at most once.
    `specular` is true for a mirror reflection ray. Specular rays never read
    or write the cache, and they do see emitters (there is no light sampling
    for a delta lobe). `dd` is the diffuse depth, used for coverage statistics.
  */
  Tracer.prototype.radiance = function (ox, oy, oz, dx, dy, dz, depth, width, spread, ancestorCached, specular, dd, out) {
    var cfg = this.config, hit = this.hits[depth];
    if (!this.intersect(ox, oy, oz, dx, dy, dz, 1e30, hit)) return;
    var mat = hit.quad.mat;
    if (mat.emission) {
      /*
        A diffuse ray's light is counted by next event estimation. A specular
        ray sees the light only while no diffuse bounce precedes it: the
        diffuse -> specular -> light path (a caustic) is cut, as in any plain
        path tracer. Production clamps it and supplies the caustic from photons.
      */
      if (specular && hit.front && dd === 0) { out[0] += mat.emission[0]; out[1] += mat.emission[1]; out[2] += mat.emission[2]; }
      return;
    }

    var footprint = width + hit.t * spread;
    var cache = this.cache;
    /*
      Only diffuse rays interact with the cache. A diffuse ray landing on a
      mirror may read and write like on any surface (production only excludes
      refractive shaders); cacheOnSpecular can turn that off.
    */
    var canCache = cache && !specular && (cfg.cacheOnSpecular || !mat.mirror);

    /* READ: in any mode but seed, when the cache has something to offer. */
    if (canCache && this.cacheMode !== CacheMode.SEED && cache.count > 0) {
      var r = cfg.searchRadiusFactor * footprint;
      var idx = cache.findNearest(hit.px, hit.py, hit.pz, hit.nx, hit.ny, hit.nz, r);
      this.stats.lookups++;
      if (dd === 1) this.stats.lookups1++;
      if (idx >= 0) {
        this.stats.hits++;
        if (dd === 1) this.stats.hits1++;
        var Lc = cache.L;
        out[0] += Lc[3 * idx]; out[1] += Lc[3 * idx + 1]; out[2] += Lc[3 * idx + 2];
        return;
      }
      this.stats.misses++;
    }

    /* Not served by the cache: the shader runs. */
    this.shade();

    /* WRITE decision, mirrors the production write filter. */
    var write = false;
    if (canCache && this.cacheMode !== CacheMode.READ && this.cacheMode !== CacheMode.OFF && !ancestorCached) {
      if (this.cacheMode === CacheMode.SEED || cache.count === 0 || this.rng.next() < cfg.progressiveRate) {
        write = true;
      }
    }
    var K = write ? cfg.cacheOversampling : 1;

    var Lo0 = 0, Lo1 = 0, Lo2 = 0, k;
    var tmp = this.tmps[depth]; tmp[0] = tmp[1] = tmp[2] = 0;
    var a = albedoAt(hit);
    var px = hit.px, py = hit.py, pz = hit.pz;
    var nx = hit.nx, ny = hit.ny, nz = hit.nz;

    if (mat.mirror) {
      /* Perfect mirror: one deterministic direction, a specular child ray. */
      if (depth < cfg.maxDepth) {
        var ndi = dx * nx + dy * ny + dz * nz;
        var rx = dx - 2 * ndi * nx, ry = dy - 2 * ndi * ny, rz = dz - 2 * ndi * nz;
        for (k = 0; k < K; k++) {
          tmp[0] = tmp[1] = tmp[2] = 0;
          this.radiance(px + nx * EPS, py + ny * EPS, pz + nz * EPS, rx, ry, rz,
            depth + 1, footprint, spread, ancestorCached || write, true, dd, tmp);
          Lo0 += a[0] * tmp[0]; Lo1 += a[1] * tmp[1]; Lo2 += a[2] * tmp[2];
        }
      }
    } else {
      for (k = 0; k < K; k++) this.direct(hit, tmp);
      Lo0 += tmp[0]; Lo1 += tmp[1]; Lo2 += tmp[2];

      if (depth < cfg.maxDepth) {
        /* Russian roulette past the third bounce. */
        var p = depth >= 3 ? 0.7 : 1.0;
        var dir = this.dirs[depth];
        for (k = 0; k < K; k++) {
          if (p < 1 && this.rng.next() >= p) continue;
          this.sampleDiffuse(hit, dir);
          tmp[0] = tmp[1] = tmp[2] = 0;
          this.radiance(px + nx * EPS, py + ny * EPS, pz + nz * EPS,
            dir[0], dir[1], dir[2], depth + 1, footprint, cfg.diffuseSpread, ancestorCached || write, false, dd + 1, tmp);
          Lo0 += a[0] * tmp[0] / p; Lo1 += a[1] * tmp[1] / p; Lo2 += a[2] * tmp[2] / p;
        }
      }
    }
    Lo0 /= K; Lo1 /= K; Lo2 /= K;

    if (write) {
      this.pending.push(px, py, pz, nx, ny, nz, Lo0, Lo1, Lo2);
      this.stats.written++;
    }
    out[0] += Lo0; out[1] += Lo1; out[2] += Lo2;
  };

  /*
    One camera ray through pixel (fx, fy) in continuous pixel coordinates,
    split into `shadingSamples` first-bounce branches. Writes radiance to out.
  */
  Tracer.prototype.cameraSample = function (fx, fy, w, h, shadingSamples, out) {
    var cam = CAMERA;
    var sx = (2 * fx / w - 1) * cam.tanHalf * (w / h);
    var sy = (1 - 2 * fy / h) * cam.tanHalf;
    var l = Math.sqrt(sx * sx + sy * sy + 1);
    var dx = sx / l, dy = sy / l, dz = -1 / l;
    var hit = this.hits[0];
    this.stats.paths++;
    if (!this.intersect(cam.pos[0], cam.pos[1], cam.pos[2], dx, dy, dz, 1e30, hit, true)) return;
    var mat = hit.quad.mat;
    if (mat.emission) {
      if (hit.front) { out[0] += mat.emission[0]; out[1] += mat.emission[1]; out[2] += mat.emission[2]; }
      return;
    }
    /* Camera hits are always shaded. */
    this.shade();
    /* Footprint of the camera ray at the hit: one pixel. */
    var pixelSpread = 2 * cam.tanHalf / h;
    var footprint = hit.t * pixelSpread;
    var a = albedoAt(hit), cfg = this.config;
    var tmp = this.tmps[0], dir = this.dirs[0];
    var px = hit.px, py = hit.py, pz = hit.pz, nx = hit.nx, ny = hit.ny, nz = hit.nz;
    var acc0 = 0, acc1 = 0, acc2 = 0, s;
    if (mat.mirror) {
      /*
        Camera hit on the mirror: a specular ray, which can never use the
        cache. Whatever it reflects is shaded by brute force at depth 1; the
        diffuse bounces leaving that surface (depth 2) use the cache normally.
      */
      var ndi = dx * nx + dy * ny + dz * nz;
      var rx = dx - 2 * ndi * nx, ry = dy - 2 * ndi * ny, rz = dz - 2 * ndi * nz;
      for (s = 0; s < shadingSamples; s++) {
        tmp[0] = tmp[1] = tmp[2] = 0;
        this.radiance(px + nx * EPS, py + ny * EPS, pz + nz * EPS, rx, ry, rz,
          1, footprint, pixelSpread, false, true, 0, tmp);
        acc0 += a[0] * tmp[0]; acc1 += a[1] * tmp[1]; acc2 += a[2] * tmp[2];
      }
    } else {
      for (s = 0; s < shadingSamples; s++) {
        tmp[0] = tmp[1] = tmp[2] = 0;
        this.direct(hit, tmp);
        acc0 += tmp[0]; acc1 += tmp[1]; acc2 += tmp[2];
        if (cfg.maxDepth >= 1) {
          this.sampleDiffuse(hit, dir);
          tmp[0] = tmp[1] = tmp[2] = 0;
          this.radiance(px + nx * EPS, py + ny * EPS, pz + nz * EPS, dir[0], dir[1], dir[2],
            1, footprint, cfg.diffuseSpread, false, false, 1, tmp);
          acc0 += a[0] * tmp[0]; acc1 += a[1] * tmp[1]; acc2 += a[2] * tmp[2];
        }
      }
    }
    out[0] += acc0 / shadingSamples; out[1] += acc1 / shadingSamples; out[2] += acc2 / shadingSamples;
  };

  function newStats() {
    return { paths: 0, rays: 0, lookups: 0, hits: 0, misses: 0, written: 0, lookups1: 0, hits1: 0, shaded: 0 };
  }

  /* ----------------------------------------------------------- The cache */

  /*
    Radiance cache: a uniform grid over the room. Production uses a lock-free
    octree; the grid keeps the toy readable. Points are appended only.
    Lookup is nearest point under a normal-penalised distance, within a
    radius, exactly like the production point cache.
  */
  function RadianceCache(opts) {
    opts = opts || {};
    this.cell = opts.cellSize || 0.08;
    this.min = [-1.05, -0.05, -1.05];
    this.dim = [Math.ceil(2.1 / this.cell), Math.ceil(2.1 / this.cell), Math.ceil(2.1 / this.cell)];
    this.normalPenalty = opts.normalPenalty == null ? 1.0 : opts.normalPenalty;
    var ncells = this.dim[0] * this.dim[1] * this.dim[2];
    this.head = new Int32Array(ncells).fill(-1);
    this.cellCount = new Uint32Array(ncells);
    this.capacity = 4096;
    this.count = 0;
    this.P = new Float32Array(3 * this.capacity);
    this.N = new Float32Array(3 * this.capacity);
    this.L = new Float32Array(3 * this.capacity);
    this.next = new Int32Array(this.capacity);
  }

  RadianceCache.prototype.cellIndex = function (x, y, z) {
    var c = this.cell, m = this.min, d = this.dim;
    var i = Math.floor((x - m[0]) / c), j = Math.floor((y - m[1]) / c), k = Math.floor((z - m[2]) / c);
    i = i < 0 ? 0 : i >= d[0] ? d[0] - 1 : i;
    j = j < 0 ? 0 : j >= d[1] ? d[1] - 1 : j;
    k = k < 0 ? 0 : k >= d[2] ? d[2] - 1 : k;
    return (i * d[1] + j) * d[2] + k;
  };

  RadianceCache.prototype.grow = function (needed) {
    var cap = this.capacity;
    while (cap < needed) cap *= 2;
    function up(a, n) { var b = new a.constructor(n); b.set(a); return b; }
    this.P = up(this.P, 3 * cap); this.N = up(this.N, 3 * cap); this.L = up(this.L, 3 * cap);
    this.next = up(this.next, cap);
    this.capacity = cap;
  };

  /* Append points from a flat array [P(3) N(3) L(3)]* */
  RadianceCache.prototype.addPoints = function (flat) {
    var n = flat.length / 9;
    if (this.count + n > this.capacity) this.grow(this.count + n);
    for (var i = 0; i < n; i++) {
      var o = 9 * i, idx = this.count++;
      this.P[3 * idx] = flat[o]; this.P[3 * idx + 1] = flat[o + 1]; this.P[3 * idx + 2] = flat[o + 2];
      this.N[3 * idx] = flat[o + 3]; this.N[3 * idx + 1] = flat[o + 4]; this.N[3 * idx + 2] = flat[o + 5];
      this.L[3 * idx] = flat[o + 6]; this.L[3 * idx + 1] = flat[o + 7]; this.L[3 * idx + 2] = flat[o + 8];
      var c = this.cellIndex(flat[o], flat[o + 1], flat[o + 2]);
      this.next[idx] = this.head[c];
      this.head[c] = idx;
      this.cellCount[c]++;
    }
  };

  /*
    Nearest point to (x,y,z) with a normal compatible with (nx,ny,nz), within
    radius r. Distance is inflated for misaligned normals using the local
    density as scale, and points facing away are rejected outright.
  */
  RadianceCache.prototype.findNearest = function (x, y, z, nx, ny, nz, r) {
    var c = this.cell, m = this.min, d = this.dim;
    var i0 = Math.max(0, Math.floor((x - r - m[0]) / c)), i1 = Math.min(d[0] - 1, Math.floor((x + r - m[0]) / c));
    var j0 = Math.max(0, Math.floor((y - r - m[1]) / c)), j1 = Math.min(d[1] - 1, Math.floor((y + r - m[1]) / c));
    var k0 = Math.max(0, Math.floor((z - r - m[2]) / c)), k1 = Math.min(d[2] - 1, Math.floor((z + r - m[2]) / c));
    var best = r * r, bestIdx = -1;
    var P = this.P, N = this.N, next = this.next, head = this.head, cnt = this.cellCount;
    var pen = this.normalPenalty, c2 = c * c;
    for (var i = i0; i <= i1; i++) for (var j = j0; j <= j1; j++) for (var k = k0; k <= k1; k++) {
      var ci = (i * d[1] + j) * d[2] + k;
      var idx = head[ci];
      if (idx < 0) continue;
      /* Density estimate: area per point in this cell. */
      var fakeR2 = c2 / cnt[ci];
      while (idx >= 0) {
        var ndot = nx * N[3 * idx] + ny * N[3 * idx + 1] + nz * N[3 * idx + 2];
        if (ndot > 0.01) {
          var ex = x - P[3 * idx], ey = y - P[3 * idx + 1], ez = z - P[3 * idx + 2];
          var d2 = ex * ex + ey * ey + ez * ez;
          var inc = (1 - ndot) * pen;
          d2 += fakeR2 * inc * inc;
          if (d2 < best) { best = d2; bestIdx = idx; }
        }
        idx = next[idx];
      }
    }
    return bestIdx;
  };

  /* --------------------------------------------------------------- Jobs */

  var DEFAULT_CONFIG = {
    width: 160, height: 160,
    pixelSamples: 8,            /* camera rays per pixel */
    shadingSamples: 128,         /* first-hit branches per pixel, spread over camera rays */
    maxDepth: 6,
    diffuseSpread: 0.25,        /* footprint growth per unit distance after a diffuse bounce */
    searchRadiusFactor: 0.25,   /* search radius = factor * footprint, as in production */
    normalPenalty: 1.0,
    seedUndersampling: 256,     /* seed pass: shading samples divided by this */
    bounceOversampling: 8,      /* seed pass: sub-paths at the cached bounce */
    progressiveRate: 1 / 250,   /* caching rate in progressive mode */
    cacheOversampling: 1,       /* derived; see derive() */
    cacheOnSpecular: true,      /* diffuse rays landing on the mirror may read/write, as in production */
    shadingCost: 4              /* synthetic work per shader call, in scene intersections */
  };

  /*
    Derived sampling quantities, following the production seed-pass budget.
    Seed pass: one camera ray per pixel, shading samples divided by 256, the
    first diffuse bounce oversampled so the cache keeps its quality.
  */
  function derive(cfg) {
    var perRay = cfg.shadingSamples / cfg.pixelSamples;
    var wantedSeed = Math.max(cfg.shadingSamples, 1) / cfg.seedUndersampling;
    var seedPerRay = Math.max(1, wantedSeed);
    var K = Math.max(1, Math.round(wantedSeed / seedPerRay * cfg.bounceOversampling));
    return {
      shadingPerCameraRay: Math.max(1, Math.round(perRay)),
      seedShadingPerCameraRay: Math.round(seedPerRay),
      cacheOversampling: K
    };
  }

  /*
    Run one job and return its result. A job covers a tile of the image.
    step > 1 means a coarse progressive pass: one camera ray per step x step
    block. Results are block sums.
  */
  Tracer.prototype.runJob = function (job) {
    var cfg = this.config;
    this.stats = newStats();
    this.pending = [];
    this.cacheMode = job.cacheMode;
    this.rng = new RNG(job.seed);
    var w = cfg.width, h = cfg.height, step = job.step;
    var bw = Math.ceil((job.x1 - job.x0) / step), bh = Math.ceil((job.y1 - job.y0) / step);
    var sum = new Float32Array(3 * bw * bh);
    var cnt = new Float32Array(bw * bh);
    var cov = new Float32Array(2 * bw * bh);
    var out = [0, 0, 0];
    var rng = this.rng;
    for (var by = 0; by < bh; by++) {
      for (var bx = 0; bx < bw; bx++) {
        var x0 = job.x0 + bx * step, y0 = job.y0 + by * step;
        var bi = by * bw + bx;
        var l1 = this.stats.lookups1, h1 = this.stats.hits1;
        for (var s = 0; s < job.cameraRays; s++) {
          var fx = x0 + rng.next() * Math.min(step, w - x0);
          var fy = y0 + rng.next() * Math.min(step, h - y0);
          out[0] = out[1] = out[2] = 0;
          this.cameraSample(fx, fy, w, h, job.shadingSamples, out);
          sum[3 * bi] += out[0]; sum[3 * bi + 1] += out[1]; sum[3 * bi + 2] += out[2];
          cnt[bi] += 1;
        }
        cov[2 * bi] += this.stats.lookups1 - l1;
        cov[2 * bi + 1] += this.stats.hits1 - h1;
      }
    }
    return {
      id: job.id, x0: job.x0, y0: job.y0, x1: job.x1, y1: job.y1, step: step, bw: bw, bh: bh,
      sum: sum, cnt: cnt, cov: cov, stats: this.stats,
      points: new Float32Array(this.pending)
    };
  };

  /* ------------------------------------------------- Display and metrics */

  var EXPOSURE = 4.0;
  function tonemap(v) {
    v *= EXPOSURE;
    if (v <= 0) return 0;
    if (v >= 1) return 1;
    return Math.pow(v, 1 / 2.2);
  }

  /* Project a world point to pixel coordinates; null when behind the camera. */
  function project(x, y, z, w, h) {
    var cam = CAMERA;
    var dx = x - cam.pos[0], dy = y - cam.pos[1], dz = z - cam.pos[2];
    if (dz >= -1e-6) return null;
    var sx = -dx / dz / (cam.tanHalf * (w / h)), sy = -dy / dz / cam.tanHalf;
    return [(sx + 1) * 0.5 * w, (1 - sy) * 0.5 * h];
  }

  var api = {
    CacheMode: CacheMode, RNG: RNG, Tracer: Tracer, RadianceCache: RadianceCache,
    SCENE: SCENE, CAMERA: CAMERA, DEFAULT_CONFIG: DEFAULT_CONFIG, derive: derive,
    tonemap: tonemap, project: project, newStats: newStats
  };

  /* ------------------------------------------------------ Worker driver */

  var isWorker = typeof WorkerGlobalScope !== 'undefined' && typeof importScripts === 'function';
  if (isWorker) {
    var tracer = null, cache = null;
    root.onmessage = function (ev) {
      var msg = ev.data;
      if (msg.type === 'init') {
        tracer = new Tracer(msg.config);
        cache = msg.config.useCache
          ? new RadianceCache({ cellSize: msg.config.cellSize, normalPenalty: msg.config.normalPenalty })
          : null;
        tracer.cache = cache;
        root.postMessage({ type: 'ready' });
      } else if (msg.type === 'points') {
        if (cache) cache.addPoints(msg.points);
      } else if (msg.type === 'job') {
        var res = tracer.runJob(msg.job);
        res.type = 'result';
        root.postMessage(res, [res.sum.buffer, res.cnt.buffer, res.cov.buffer, res.points.buffer]);
      }
    };
  }

  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.DRC = api;
})(typeof self !== 'undefined' ? self : this);
