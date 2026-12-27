// OpenHalal OCR: read an ingredient list from a photo, in the browser.
//
// web/index.html loads this file only once a photo has been chosen, and this
// file loads Tesseract.js only when it is asked to recognise one, so a visitor
// who types a list or scans a barcode downloads none of it.
//
// None of the Tesseract files are in git. scripts/fetch_ocr_assets.py
// downloads them and checks every sha256 against web/ocr-assets.json, and
// .github/workflows/pages.yml runs the same script before deploying.
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.OpenHalalOCR = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  // Paths are relative to the demo page, so the same strings work in the
  // repository (web/ocr/) and on Pages (_site/ocr/).
  const ASSETS = {
    script: 'ocr/tesseract.min.js',
    worker: 'ocr/worker.min.js',
    // A directory, not a file: the worker feature-detects the device and picks
    // tesseract-core-relaxedsimd-lstm.wasm.js, tesseract-core-simd-lstm.wasm.js
    // or tesseract-core-lstm.wasm.js itself. All three are pinned, because a
    // phone that gets a 404 here sees a blank button and no error.
    core: 'ocr',
    lang: 'ocr/lang',
    language: 'eng',
    // tessdata_fast's eng.traineddata is 4.1 MB and is not gzipped, so the
    // worker is told to ask for it as it is. A gzipped model would set this to
    // true and be named eng.traineddata.gz.
    gzip: false,
    // Tesseract.js keeps the traineddata in IndexedDB under this prefix. Bump
    // it when the pinned model changes, or returning visitors keep the old one.
    cache: 'openhalal-ocr-eng-best-int-1.0.0',
  };

  // The builds the worker can ask for at oem 1, in the order its own feature
  // detection tries them. Kept here so the manifest test can prove that every
  // one of them is pinned, and fails when a build is added or renamed.
  // Longest text the demo will accept from one photo.
  const MAX_TEXT_LENGTH = 4000;

  // How long a decode, a script load or a HEAD check may take. Without a deadline
  // a hang there leaves the queue unresolved and every later photo waiting.
  const DECODE_TIMEOUT_MS = 20000;

  const CORE_BUILDS = [
    'tesseract-core-relaxedsimd-lstm.wasm.js',
    'tesseract-core-simd-lstm.wasm.js',
    'tesseract-core-lstm.wasm.js',
  ];

  // A phone photo is 12 megapixels and 4000px wide; the recogniser works on a
  // few hundred thousand pixels. Downscaling first is most of the difference
  // between "works" and "runs out of memory on iOS".
  const MAX_SIDE = 1600;
  // A bound on absurd inputs, checked before anything is decoded.
  const MAX_FILE_BYTES = 40 * 1024 * 1024;
  // The recogniser reports progress as it works, so the deadline that matters is time
  // without progress rather than a wall clock: a slow phone that is still reading is not
  // cut off, and a worker that has stopped saying anything is.
  const STALL_TIMEOUT_MS = 20000;
  // Creation gets an absolute ceiling of its own, and it is generous on purpose. The
  // recogniser reads the core and the language data in full before it reports any
  // advancement, so a progress-based deadline cannot tell a slow download that is working
  // from a dead one: progress is the wrong signal for this phase. A wall clock is the
  // right one, and the number comes from the download itself. The manifest pins 16,023,152
  // bytes across nine files; a 400 kbit/s connection - slow 3G, roughly 50 KiB/s - moves
  // that in about 313 seconds. Eight minutes is half again that headroom, so a phone on a
  // bad train connection finishes, and a creation that is truly dead still ends inside the
  // time a reader would wait before giving up on the page.
  const CREATION_CEILING_MS = 480000;
  const ENCODE_TIMEOUT_MS = 15000;

  // Words the demo shows. They live here rather than in index.html because
  // nothing on the page needs them until a photo exists.
  const COPY = {
    en: {
      loading: 'Loading text recognition…',
      reading: 'Reading the photo…',
      empty: 'No text found in that photo. Try again with more light, and hold the label flat.',
      failed: 'Text recognition failed. You can still type the ingredients.',
      missing: 'The recognition files are not in this copy of the demo: run python3 scripts/fetch_ocr_assets.py',
      hard: 'The photo was hard to read: check every word above against the label.',
      replace: 'Replace the ingredients already in the box with this photo?',
      busy: 'Still reading the first photo: one moment.',
    },
    fr: {
      loading: 'Chargement de la reconnaissance de texte…',
      reading: 'Lecture de la photo…',
      empty: 'Aucun texte trouvé sur cette photo. Réessayez avec plus de lumière et tenez l’étiquette bien à plat.',
      failed: 'La reconnaissance de texte a échoué. Vous pouvez toujours saisir les ingrédients.',
      missing: 'Les fichiers de reconnaissance ne sont pas dans cette copie de la démo : lancez python3 scripts/fetch_ocr_assets.py',
      hard: 'La photo était difficile à lire : vérifiez chaque mot ci-dessus sur l’étiquette.',
      replace: 'Remplacer les ingrédients déjà saisis par cette photo ?',
      busy: 'Lecture de la première photo en cours : un instant.',
    },
    ar: {
      loading: 'جارٍ تحميل التعرّف على النص…',
      reading: 'جارٍ قراءة الصورة…',
      empty: 'لم يُعثر على نص في هذه الصورة. أعد المحاولة في ضوء أفضل مع تثبيت الملصق.',
      failed: 'تعذّر التعرّف على النص. يمكنك كتابة المكوّنات يدويًا.',
      missing: 'ملفات التعرّف على النص غير موجودة في هذه النسخة من العرض: شغّل python3 scripts/fetch_ocr_assets.py',
      hard: 'كانت الصورة صعبة القراءة: راجع كل كلمة أعلاه على الملصق.',
      replace: 'استبدال المكوّنات المكتوبة في الحقل بهذه الصورة؟',
      busy: 'لا يزال يقرأ الصورة الأولى: لحظة.',
    },
  };

  function copy(lang) {
    return COPY[lang] || COPY.en;
  }

  // Longest side capped, aspect ratio kept. Never returns a zero dimension.
  function targetSize(width, height, max) {
    const longest = Math.max(width, height);
    if (!longest || longest <= max) return { width: width, height: height };
    const scale = max / longest;
    return {
      width: Math.max(1, Math.round(width * scale)),
      height: Math.max(1, Math.round(height * scale)),
    };
  }

  function absolute(assetPath) {
    return new URL(assetPath, document.baseURI).href;
  }

  function loadScript(src) {
    return new Promise(function (resolve, reject) {
      const element = document.createElement('script');
      element.src = src;
      element.onload = function () { resolve(); };
      element.onerror = function () { reject(new Error('assets-missing')); };
      document.head.appendChild(element);
    });
  }

  let assetsChecked = false;

  // A clone without the downloaded files is the common failure, and it
  // otherwise surfaces as a worker that never finishes. One HEAD request, once
  // per page, turns it into a sentence a contributor can act on.
  async function assertAssets() {
    if (assetsChecked) return;
    let response;
    try {
      response = await withTimeout(fetch(absolute(ASSETS.worker), { method: 'HEAD' }), DECODE_TIMEOUT_MS);
    } catch (_) {
      throw new Error('assets-missing');
    }
    if (!response || !response.ok) throw new Error('assets-missing');
    assetsChecked = true;
  }

  async function loadTesseract() {
    if (typeof globalThis.Tesseract !== 'undefined') return globalThis.Tesseract;
    await withTimeout(loadScript(absolute(ASSETS.script)), DECODE_TIMEOUT_MS);
    if (typeof globalThis.Tesseract === 'undefined') throw new Error('assets-missing');
    return globalThis.Tesseract;
  }

  function loadImageElement(file, ms) {
    return new Promise(function (resolve, reject) {
      const url = URL.createObjectURL(file);
      const image = new Image();
      // A load that never finishes never fires either callback, so the deadline revokes the
      // URL itself: an object URL holds the file alive until it is revoked.
      const timer = setTimeout(function () {
        image.onload = null;
        image.onerror = null;
        URL.revokeObjectURL(url);
        reject(new Error('image'));
      }, ms || DECODE_TIMEOUT_MS);
      image.onload = function () { clearTimeout(timer); URL.revokeObjectURL(url); resolve(image); };
      image.onerror = function () { clearTimeout(timer); URL.revokeObjectURL(url); reject(new Error('image')); };
      image.src = url;
    });
  }

  // Phones store the rotation in EXIF, so the pixels can arrive sideways.
  // createImageBitmap applies it where the browser supports the option, and an
  // <img> element does in the browsers that do not.
  async function prepareImage(file, options) {
    if (file && typeof file.size === 'number' && file.size > MAX_FILE_BYTES) {
      throw new Error('image-too-large');
    }
    const decodeMs = options && Number.isFinite(options.decodeTimeoutMs) ? options.decodeTimeoutMs : DECODE_TIMEOUT_MS;
    let source;
    // The decode is raced against a deadline, and the loser does not disappear: a bitmap
    // that arrives after the fallback took over still holds the whole photo in memory. It
    // is closed when it arrives, rather than dropped on the floor.
    let decoding = null;
    try {
      // Inside the try, so a browser without createImageBitmap at all - a synchronous
      // ReferenceError, not a rejected promise - still reaches the img fallback below.
      decoding = createImageBitmap(file, { imageOrientation: 'from-image' });
      source = await withTimeout(decoding, decodeMs);
    } catch (_) {
      // A promise that lost the race still delivers its bitmap, and that bitmap holds the
      // whole photo: it is closed when it arrives rather than left for the collector.
      if (decoding) {
        decoding.then(function (late) {
          if (late && typeof late.close === 'function') late.close();
        }, function () {});
      }
      source = await withTimeout(loadImageElement(file, decodeMs), decodeMs);
    }
    try {
      const size = targetSize(source.width, source.height, MAX_SIDE);
      // The canvas is not only for the downscale. The bitmap has already had the photo's
      // EXIF rotation applied to its pixels, while the File has not: handing the File on
      // when no downscale is needed would send a sub-1600px portrait photo to the reader
      // sideways, with the label running up the page. So every photo goes through the
      // canvas, and the orientation comes with it.
      const canvas = document.createElement('canvas');
      canvas.width = size.width;
      canvas.height = size.height;
      canvas.getContext('2d').drawImage(source, 0, 0, size.width, size.height);
      // The bitmap is no longer needed once it has been drawn: release it before
      // encoding, so a slow encoder does not hold the full-size image as well.
      if (source && source.close) {
        source.close();
        source = null;
      }
      return await encodeCanvas(canvas, 0.9);
    } finally {
      if (source && source.close) source.close();
    }
  }

  // The cap, applied on a boundary. Cutting at the limit alone splits the last ingredient
  // in half, and half an ingredient ("gelatine de po") reads as nothing at all, so the cut
  // lands on the last separator before the limit instead. The result says it was cut, and
  // the page keeps that with the text: a list that was cut is a list whose end nobody has
  // seen.
  function truncateText(text, limit) {
    const max = limit === undefined ? MAX_TEXT_LENGTH : limit;
    if (text.length <= max) return { text: text, truncated: false };
    const window = text.slice(0, max);
    const at = Math.max(window.lastIndexOf(','), window.lastIndexOf(';'), window.lastIndexOf('\n'), window.lastIndexOf(' '));
    return { text: (at > 0 ? window.slice(0, at) : window).trim(), truncated: true };
  }

  // What the engine's answer becomes. A cap on what it can hand back, so a photograph of a
  // wall of text does not become a megabyte in a link, applied on a boundary and reported:
  // a list that was cut is a list whose end nobody has seen.
  function toResult(data) {
    const cut = truncateText(String((data && data.text) || '').trim());
    return {
      text: cut.text,
      truncated: cut.truncated,
      confidence: Number(data && data.confidence) || 0,
    };
  }

  // A canvas that cannot encode has to fail the scan. Handing the original photo
  // to the worker instead is exactly the full-size decode the downscale exists to
  // avoid, and it would report success while doing it.
  async function encodeCanvas(canvas, quality, timeoutMs) {
    const encoded = new Promise(function (resolve) {
      canvas.toBlob(resolve, 'image/jpeg', quality);
    });
    // A callback that never fires would otherwise leave the page waiting for ever.
    const blob = await withTimeout(encoded, timeoutMs || ENCODE_TIMEOUT_MS);
    if (!blob) throw new Error('encode-failed');
    return blob;
  }

  // A worker has no deadline of its own. Creation is the slowest part of a cold read on
  // a phone - the core and the language data are megabytes - and it is the phase that
  // reports progress, so the only limit that fits it is the stall watch: a creation that
  // keeps saying it is working is not cut off, and one that stops saying anything runs
  // out with everything else. An inner wall clock here fired first at twenty seconds and
  // killed reads that were making progress, which is the bug this shape removes.
  // Terminating is cleanup, so it never decides the outcome of a read and never leaves a
  // rejection behind for the process to find later: the call is made, not awaited, and a
  // rejection is caught. One place, so every path that closes a worker is guarded the same
  // way - the worker a read still holds, the one an abandonment found, and the one that
  // arrives after the read has already returned.
  function closeWorker(worker) {
    if (!worker || typeof worker.terminate !== 'function') return;
    try {
      const closing = worker.terminate();
      if (closing && typeof closing.catch === 'function') closing.catch(function () {});
    } catch (_) { /* nothing left to close */ }
  }

  // A worker that becomes ready after the read was abandoned is still terminated, so a
  // failed scan cannot leave one running behind the next attempt. `isAbandoned` is how
  // the caller reports that: it is a question, asked once, when the worker arrives.
  async function openWorker(create, isAbandoned, ceilingMs) {
    const abandoned = function () { return typeof isAbandoned === 'function' && isAbandoned(); };
    let ceilingFired = false;
    // A read that has already given up never starts a worker: the caller is gone, and a
    // worker built for nobody is a megabyte of wasm running on someone's phone with no
    // one holding the handle to kill it.
    if (abandoned()) return null;
    const creating = Promise.resolve().then(function () {
      // Asked again here because the abandonment can happen between the check above and
      // this microtask, and that is the gap a caller returning leaves open.
      if (abandoned()) return null;
      return create();
    });
    creating.then(function (late) {
      if (late && (abandoned() || ceilingFired)) closeWorker(late);
    }, function () {});
    // The ceiling is a policy number, not a behaviour: a test may shorten it to prove the
    // abandonment and termination paths without waiting eight minutes, and every other
    // line of this function is the production one.
    return withTimeout(creating, ceilingMs || CREATION_CEILING_MS, function () { ceilingFired = true; });
  }

  // A promise that rejects when `ms` passes without a re-arm. The caller arms it, and
  // re-arms it on every sign of progress.
  function stallWatch(ms) {
    let timer = null;
    const watch = { promise: null, arm: null, stop: null };
    watch.promise = new Promise(function (resolve, reject) {
      watch.arm = function () {
        if (timer) clearTimeout(timer);
        timer = setTimeout(function () { reject(new Error('timeout')); }, ms);
      };
      watch.stop = function () { if (timer) clearTimeout(timer); };
    });
    return watch;
  }

  function withTimeout(promise, ms, onAbandon) {
    let timer;
    const timeout = new Promise(function (resolve, reject) {
      timer = setTimeout(function () {
        if (onAbandon) onAbandon();
        reject(new Error('timeout'));
      }, ms);
    });
    return Promise.race([promise, timeout]).finally(function () { clearTimeout(timer); });
  }

  // One worker per photo, terminated afterwards: the core is a few megabytes of
  // WebAssembly and a phone should not hold two of them.
  // The whole path from request to result, under one deadline: the asset check, the cold
  // worker and the recognition are all inside it, because the cold load is the slow part
  // on a phone. The deadline is time without progress, re-armed by every message the
  // recogniser sends, so a slow start that is working is not cut off and a hung one is.
  async function runWithStall(steps, options) {
    const settings = options || {};
    const progress = settings.onProgress || function () {};
    const stall = stallWatch(settings.stallMs || STALL_TIMEOUT_MS);
    // Work that outlives the deadline is abandoned, not cancelled: the losing promise
    // cannot be stopped, so it is told to clean up after itself instead. A worker created
    // after the read gave up is the case that matters, and it is a megabyte of wasm left
    // running on someone's phone if nobody says so.
    const abandoners = [];
    // The short deadline is a recognition deadline, so the logger arms it only while
    // recognition is the phase that is running. Pinned Tesseract v7 reports
    // "loading language traineddata progress=0" before the fetch and the next advancement
    // only once the whole file has been read, so a startup message does not mean the
    // download is alive, and treating it as progress cuts off a working transfer. A
    // message that arrives after the read has settled is ignored outright rather than
    // queued, so nothing that lands late can re-arm a deadline nobody is waiting on.
    let recognising = false;
    let settled = false;
    const control = {
      progress: progress,
      arm: function () { if (recognising && !settled) stall.arm(); },
      onAbandon: function (fn) { abandoners.push(fn); },
      // The phase the ceiling owns: the short timer stops and stays stopped.
      hold: function () { stall.stop(); },
      // Recognition is starting, and the first phase of it is bounded like the rest.
      beginRecognition: function () { recognising = true; stall.arm(); },
      endRecognition: function () { recognising = false; },
    };
    // Armed before the first step: a start that never reports progress has to run out.
    stall.arm();
    const work = Promise.resolve().then(function () { return steps(control); });
    // The losing side of the race is abandoned, not awaited; its rejection is its own.
    work.catch(function () {});
    try {
      return await Promise.race([work, stall.promise]);
    } catch (error) {
      settled = true;
      abandoners.forEach(function (fn) {
        try { fn(); } catch (_) { /* an abandoner that throws cannot mask the failure */ }
      });
      throw error;
    } finally {
      settled = true;
      stall.stop();
    }
  }

  // `options.steps` exists so a test can drive recognise itself rather than a helper
  // standing in for it: the deadline has to be attached to the real path, and only a
  // test that goes through recognise can fail when it is attached to the wrong phase.
  // Production passes no steps and every one of them is the real thing. Each step is
  // handed the control the deadline re-arms through, so an injected slow start can say
  // it is working exactly where the recogniser's logger would.
  async function recognise(file, options) {
    const injected = (options && options.steps) || {};
    return runWithStall(async function (control) {
      // Registered before the first await: an abandonment during the asset check or the
      // cold load has to be known to the steps that come after it, or the read goes on
      // and builds a worker for a caller that has already gone.
      let abandoned = false;
      let created = null;
      // Cleanup runs once, whichever path reaches it: the abandonment and the finally both
      // ask for it, and a second terminate on a dead worker is a throw at best.
      let terminated = false;
      const stopWorker = function (target) {
        if (!target || terminated) return;
        terminated = true;
        closeWorker(target);
      };
      control.onAbandon(function () {
        abandoned = true;
        stopWorker(created);
      });
      await (injected.assertAssets || assertAssets)(control);
      const Tesseract = await (injected.loadTesseract || loadTesseract)(control);
      const image = await (injected.prepareImage || prepareImage)(file, control);
      // Creation is the phase with no messages: the ceiling above owns it, and the stall
      // watch is held rather than armed so a download that is working cannot be mistaken
      // for a wedged one. It starts again the moment there is a worker to listen to.
      control.hold();
      const worker = await (injected.openWorker || openWorker)(function () {
        return Tesseract.createWorker(ASSETS.language, 1, {
          workerPath: absolute(ASSETS.worker),
          corePath: absolute(ASSETS.core),
          langPath: absolute(ASSETS.lang),
          gzip: ASSETS.gzip,
          workerBlobURL: false,
          cachePath: ASSETS.cache,
          logger: function (message) {
            if (!message) return;
            if (message.status === 'recognizing text') control.progress('reading');
            control.arm();
          },
        });
      }, function () { return abandoned; }, injected.creationCeilingMs);
      // A worker that arrives for a read that has given up never starts recognising: it
      // is terminated by the abandonment, and recognising on it would be work for nobody.
      if (!worker || abandoned) throw new Error('abandoned');
      created = worker;
      control.beginRecognition();
      try {
        const result = await worker.recognize(image);
        return toResult((result && result.data) || {});
      } finally {
        control.endRecognition();
        // An abandoned read does not terminate its own worker: the abandonment already
        // did, and stopWorker makes sure neither path does it twice.
        if (!abandoned) {
          // Not awaited: a terminate that hangs would swallow a result that has already
          // arrived, and the reader would be told the scan failed when it did not.
          terminated = true;
          closeWorker(worker);
        }
      }
    }, options);
  }

  return {
    ASSETS: ASSETS,
    COPY: COPY,
    CORE_BUILDS: CORE_BUILDS,
    MAX_SIDE: MAX_SIDE,
    MAX_TEXT_LENGTH: MAX_TEXT_LENGTH,
    DECODE_TIMEOUT_MS: DECODE_TIMEOUT_MS,
    STALL_TIMEOUT_MS: STALL_TIMEOUT_MS,
    CREATION_CEILING_MS: CREATION_CEILING_MS,
    stallWatch: stallWatch,
    runWithStall: runWithStall,
    copy: copy,
    encodeCanvas: encodeCanvas,
    prepareImage: prepareImage,
    toResult: toResult,
    truncateText: truncateText,
    openWorker: openWorker,
    targetSize: targetSize,
    recognise: recognise,
  };
});
