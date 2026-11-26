# Diffuse Ray Cache

Living documentation of the diffuse ray cache: a radiance cache that lets a
path tracer stop at the first diffuse bounce. The page explains what the cache
is, how it differs from an irradiance cache, how points are written and read,
and how batch and live renders use it. It embeds a Cornell box path tracer in
plain JavaScript that runs in four modes: batch and live, with and without the
cache, with an error-versus-time chart to compare them. The tall box is a
mirror, to show how specular rays and specular surfaces interact with the cache.

The production behaviour described is that of a shipping path tracer. The toy
keeps its decisions and constants (seed undersampling of 256, cache bounce
oversampling of 8, a 1/250 progressive write rate, a search radius of a quarter
of the ray footprint, the normal penalty) and drops everything else.

## Run it

Everything is static. Serve the folder over HTTP so that Web Workers are
allowed, then open the page:

    python3 -m http.server 8000
    # http://localhost:8000/

Opening `index.html` directly from disk also works, but the renderer then runs
on the main thread.

## Publish it

Push to GitHub and enable Pages on the main branch, root folder. No build step.

## Files

    index.html               the page
    css/site.css             styles
    js/tracer.js             scene, path tracer, radiance cache (browser, worker, node)
    js/lab.js                render scheduler, display, chart
    js/reference.js          reference image, generated
    tools/make_reference.js  regenerates js/reference.js using all cores

If you change the scene, camera or exposure in `js/tracer.js`, regenerate the
reference image or the error curves will measure the wrong thing:

    node tools/make_reference.js 4096
