'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createChecker } = require('../js/engine.js');
const OCR = require('./ocr.js');

const RULES = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'data', 'rules.json'), 'utf8'));
const MANIFEST = JSON.parse(fs.readFileSync(path.join(__dirname, 'ocr-assets.json'), 'utf8'));
const oh = createChecker(RULES);

test('every interface language has its own words', () => {
  const languages = ['en', 'fr', 'ar'];
  const keys = ['loading', 'reading', 'empty', 'failed', 'missing', 'hard', 'replace', 'busy'];
  const seen = new Map();
  for (const language of languages) {
    const words = OCR.copy(language);
    for (const key of keys) {
      assert.equal(typeof words[key], 'string', language + ' is missing ' + key);
      assert.ok(words[key].trim().length > 0, language + ' has an empty ' + key);
    }
    assert.ok(!seen.has(words.loading), 'two languages share the same loading text');
    seen.set(words.loading, language);
  }
  assert.equal(OCR.copy('de'), OCR.copy('en'), 'an unknown language falls back to English');
});

test('the files the demo asks for are the files the manifest pins', () => {
  const files = new Map(MANIFEST.assets.map((asset) => [asset.file, asset]));
  for (const [file, asset] of files) {
    assert.match(asset.sha256, /^[0-9a-f]{64}$/, file + ' needs a sha256');
    assert.ok(asset.bytes > 0, file + ' needs a size');
  }

  // Every runtime file names the version it is pinned to, and that version is
  // the one the manifest declares. A bump that forgets a URL fails here.
  const versions = MANIFEST.versions;
  for (const [file, asset] of files) {
    if (file.startsWith('ocr/LICENSES/')) continue;
    const source = /tesseract\.js-core@/.test(asset.url) ? 'tesseract.js-core'
      : /tesseract\.js@/.test(asset.url) ? 'tesseract.js'
        : /tessdata_fast/.test(asset.url) ? 'tessdata_fast'
          : null;
    assert.ok(source, file + ' does not come from a pinned source');
    assert.ok(
      asset.url.includes(versions[source]),
      file + ' is pinned to ' + versions[source] + ' in versions but its URL says otherwise'
    );
  }

  assert.ok(files.has(OCR.ASSETS.script), 'the module loads ' + OCR.ASSETS.script);
  assert.ok(files.has(OCR.ASSETS.worker), 'the module loads ' + OCR.ASSETS.worker);
  const langFile = OCR.ASSETS.language + '.traineddata' + (OCR.ASSETS.gzip ? '.gz' : '');
  assert.ok(
    files.has(OCR.ASSETS.lang + '/' + langFile),
    'the module asks the worker for ' + langFile
  );

  // The exact set of core builds the worker can ask for at oem 1. Listed by
  // name, not counted, so a core version that renames one fails here rather
  // than 404ing on the one phone that needs it.
  // Derived from the module, not written out again here: if the worker learns to
  // ask for a fourth build, or a build is renamed, this fails until the manifest
  // and its hashes follow.
  const cores = [...files.keys()].filter((file) => file.startsWith('ocr/tesseract-core-')).sort();
  const expected = OCR.CORE_BUILDS.map((name) => OCR.ASSETS.core + '/' + name).sort();
  assert.deepEqual(cores, expected, 'every build the worker can ask for must be pinned');

  // The licences ship with the files they cover.
  for (const source of ['tesseract.js', 'tesseract.js-core', 'tessdata_fast']) {
    const licence = [...files.keys()].filter(
      (file) => file.startsWith('ocr/LICENSES/') && path.basename(file).startsWith(source + '-LICENSE')
    );
    assert.equal(licence.length, 1, 'no licence shipped for ' + source);
  }
});

test('loading the module fetches nothing', () => {
  const calls = [];
  const original = globalThis.fetch;
  globalThis.fetch = function (url) {
    calls.push(url);
    return Promise.reject(new Error('the tests never touch the network'));
  };
  try {
    // Load the module again with the stub already in place: the first require at
    // the top of this file happened before it, so it could not see the initialisation.
    const modulePath = require.resolve('./ocr.js');
    delete require.cache[modulePath];
    const fresh = require('./ocr.js');
    fresh.copy('fr');
    fresh.targetSize(4032, 3024, fresh.MAX_SIDE);
    assert.equal(typeof fresh.recognise, 'function');
  } finally {
    globalThis.fetch = original;
  }
  assert.deepEqual(calls, [], 'nothing may be downloaded before a photo is recognised');
});

// OCR damage the engine already survives, measured against data/rules.json.
// Both the verdict and the exact findings are frozen for the clean string and
// for the damaged one, so a rule change shows up as a diff here instead of
// drifting quietly. Only pairs that come through unchanged belong in this list.
// Misread characters and merged words do not, on purpose: they are named in the
// pull request, and the review step is what protects them.
const CATCHABLE = [
  {
    name: 'accents lost',
    clean: 'sucre, gélatine de porc',
    ocr: 'sucre, gelatine de porc',
    verdict: 'haram',
    found: ['haram:gelatine de porc'],
  },
  {
    name: 'comma lost between words',
    clean: 'sugar, gelatin, salt',
    ocr: 'sugar gelatin salt',
    verdict: 'doubtful',
    found: ['doubtful:gelatin'],
  },
  {
    name: 'doubled space',
    clean: 'pork gelatin',
    ocr: 'pork  gelatin',
    verdict: 'haram',
    cleanFound: ['haram:pork gelatin'],
    ocrFound: ['haram:pork', 'doubtful:gelatin'],
  },
  {
    name: 'word hyphenated across a line break',
    clean: 'Zucker, Schweinegelatine',
    ocr: 'Zucker, Schweine-\ngelatine',
    verdict: 'haram',
    cleanFound: ['haram:schweinegelatine'],
    ocrFound: ['haram:schweinegelatine', 'haram:schweine'],
  },
  {
    name: 'E-number with a space',
    clean: 'sugar, E471, salt',
    ocr: 'sugar, E 471, salt',
    verdict: 'doubtful',
    cleanFound: ['doubtful:e471'],
    ocrFound: ['doubtful:e 471'],
  },
  {
    name: 'E-number with a dash',
    clean: 'sugar, E471, salt',
    ocr: 'sugar, E-471, salt',
    verdict: 'doubtful',
    cleanFound: ['doubtful:e471'],
    ocrFound: ['doubtful:e-471'],
  },
  {
    name: 'INS number run together',
    clean: 'sugar, INS 471, salt',
    ocr: 'sugar, INS471, salt',
    verdict: 'doubtful',
    cleanFound: ['doubtful:ins 471'],
    ocrFound: ['doubtful:ins471'],
  },
  {
    name: 'emulsifier split by a dash',
    clean: 'sugar, mono- and diglycerides',
    ocr: 'sugar, mono-and diglycerides',
    verdict: 'doubtful',
    cleanFound: ['doubtful:mono- and diglycerides'],
    ocrFound: ['doubtful:mono-and diglycerides'],
  },
  {
    name: 'carmine written with a space',
    clean: 'sugar, E120',
    ocr: 'sugar, E 120',
    verdict: 'doubtful',
    cleanFound: ['doubtful:e120'],
    ocrFound: ['doubtful:e 120'],
  },
];

function findings(result) {
  return result.reasons.map((reason) => reason.level + ':' + reason.found);
}

test('each measured damage keeps its verdict and its findings, string by string', () => {
  for (const pair of CATCHABLE) {
    const clean = oh.check(pair.clean);
    const damaged = oh.check(pair.ocr);
    assert.equal(clean.verdict, pair.verdict, pair.name + ': the clean text no longer reads ' + pair.verdict);
    assert.equal(damaged.verdict, pair.verdict, pair.name + ': "' + pair.ocr + '" now reads ' + damaged.verdict);
    assert.deepEqual(findings(clean), pair.cleanFound || pair.found, pair.name + ': clean findings changed');
    assert.deepEqual(findings(damaged), pair.ocrFound || pair.found, pair.name + ': damaged findings changed');
  }
});

test('a photo is scaled down to the long side the module sets', () => {
  assert.deepEqual(OCR.targetSize(4032, 3024, 1600), { width: 1600, height: 1200 });
  assert.deepEqual(OCR.targetSize(1200, 1600, 1600), { width: 1200, height: 1600 });
  assert.deepEqual(OCR.targetSize(800, 600, 1600), { width: 800, height: 600 });
  assert.deepEqual(OCR.targetSize(0, 0, 1600), { width: 0, height: 0 });
  assert.deepEqual(OCR.targetSize(4000, 1, 1600), { width: 1600, height: 1 });
});

test('a canvas that cannot encode fails the scan instead of passing the photo through', async () => {
  await assert.rejects(
    () => OCR.encodeCanvas({ toBlob: (callback) => callback(null) }, 0.9),
    /encode-failed/,
    'a null blob must not fall back to the original file'
  );
  const blob = { size: 3 };
  assert.equal(await OCR.encodeCanvas({ toBlob: (callback) => callback(blob) }, 0.9), blob);
  await assert.rejects(
    () => OCR.encodeCanvas({ toBlob: () => {} }, 0.9, 20),
    /timeout/,
    'an encoder that never calls back must not leave the page waiting'
  );
});

// The cut lands on a separator, not in the middle of a word: half an ingredient reads as
// nothing at all, and the end of a cut list is a part of the label nobody has seen.
test('a read longer than the cap is cut on a boundary and says so', () => {
  const long = 'sucre, gelatine de porc, colorant: carmin, sel, '.repeat(120);
  const result = OCR.toResult({ text: long, confidence: 91 });
  assert.equal(result.truncated, true, 'the answer says the read was cut');
  assert.ok(result.text.length <= OCR.MAX_TEXT_LENGTH, 'and it is within the cap');
  assert.ok(long.startsWith(result.text), 'the kept part is the start of the read');
  const kept = result.text.split(/[\s,]+/).filter(Boolean).pop();
  assert.ok(long.split(/[\s,]+/).includes(kept), 'and it does not end in half a word');
  assert.equal(result.confidence, 91, 'the confidence comes through');

  const text = 'sucre, gelatine de porc, colorant: carmin, sel, acide citrique';
  assert.deepEqual(OCR.truncateText(text, 4000), { text: text, truncated: false }, 'a short read is untouched');
  assert.ok(!/[,\s]/.test(text[29]), 'the limit itself falls inside a word');

  const cut = OCR.truncateText(text, 30);
  assert.equal(cut.truncated, true, 'the result says the list was cut');
  assert.ok(text.startsWith(cut.text), 'and what it kept is the start of the read');
  const words = text.split(/[\s,]+/);
  const last = cut.text.split(/[\s,]+/).filter(Boolean).pop();
  assert.ok(words.includes(last), 'the last word kept is a whole word of the read, not half of one');
  assert.notEqual(cut.text, text.slice(0, 30), 'which is not where the limit alone would have cut');
});

// A photo that needs no downscale still has to go through the canvas: the bitmap has had
// the EXIF rotation applied to its pixels and the File has not, so handing the File on
// sends a portrait phone photo to the reader sideways.
test('a photo smaller than the long side still goes through the canvas', async () => {
  const drawn = [];
  const originalBitmap = globalThis.createImageBitmap;
  const originalDocument = globalThis.document;
  const canvas = {
    width: 0,
    height: 0,
    getContext: () => ({ drawImage: (...args) => drawn.push(args) }),
    toBlob: (callback) => callback({ size: 11 }),
  };
  globalThis.createImageBitmap = async () => ({ width: 800, height: 600, close() {} });
  globalThis.document = { createElement: () => canvas };
  try {
    const file = { size: 10, name: 'small.jpg' };
    const out = await OCR.prepareImage(file);
    assert.notEqual(out, file, 'the original file must not be handed on');
    assert.equal(drawn.length, 1, 'the bitmap was drawn, which is what applies the rotation');
    assert.equal(canvas.width, 800);
    assert.equal(canvas.height, 600);
  } finally {
    globalThis.createImageBitmap = originalBitmap;
    globalThis.document = originalDocument;
  }
});

// The factory recognise builds asks the document where the assets are, so a test that
// goes through the real openWorker needs a base URI to resolve against.
function withBaseUri(run) {
  const had = Object.prototype.hasOwnProperty.call(global, 'document');
  const before = global.document;
  global.document = { baseURI: 'https://example.test/web/' };
  return Promise.resolve().then(run).finally(() => {
    if (had) global.document = before; else delete global.document;
  });
}

test('a worker that arrives after the read was abandoned is terminated, and a retry gets its own', () => withBaseUri(async () => {
  const terminated = [];
  let release;
  const late = new Promise((resolve) => { release = resolve; });
  const base = {
    assertAssets: async () => {},
    prepareImage: async () => ({}),
  };

  // The read gives up on a creation that never reports progress.
  // The ceiling is shortened here: creation is what hangs, and the ceiling is what owns
  // creation, so the read gives up on it there rather than waiting the production eight
  // minutes. The termination it then owes is the production path's.
  await assert.rejects(() => OCR.recognise({}, {
    stallMs: 30,
    steps: Object.assign({ loadTesseract: async () => ({ createWorker: () => late }), creationCeilingMs: 60 }, base),
  }), /timeout/);
  release({ recognize: async () => ({ data: {} }), terminate: () => terminated.push('late') });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(terminated, ['late'], 'the abandoned worker was left running');

  // A creation that arrives in time is used, and terminated when the read is done.
  const healthy = { recognize: async () => ({ data: { text: 'sucre', confidence: 90 } }), terminate: () => terminated.push('healthy') };
  const result = await OCR.recognise({}, {
    stallMs: 1000,
    steps: Object.assign({ loadTesseract: async () => ({ createWorker: async () => healthy }) }, base),
  });
  assert.equal(result.text, 'sucre');
  assert.deepEqual(terminated, ['late', 'healthy'], 'the healthy worker is terminated once the read is done');

  await assert.rejects(() => OCR.openWorker(() => Promise.reject(new Error('boom'))), /boom/);
}));

// The deadline covers the whole path, so a cold start that keeps reporting progress is
// not cut off: this drives the same orchestration recognise uses, with a slow start.
test('a slow start that keeps reporting progress is not cut off by the stall deadline', async () => {
  const started = Date.now();
  const result = await OCR.runWithStall(async (control) => {
    // The deadline that re-arms on progress is the recognition one, so this starts the
    // phase it belongs to before it reports anything.
    control.beginRecognition();
    for (let step = 0; step < 40; step += 1) {
      control.arm();
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    return 'read';
  }, { stallMs: 50 });
  assert.equal(result, 'read', 'a start that keeps reporting progress is not cut off');
  assert.ok(Date.now() - started >= 200, 'and it really did run past several deadlines');
});

// The same orchestration, with a start that says nothing: the deadline fires, which is
// what a wedged worker deserves.
test('a hung start with no progress fails at the stall deadline', async () => {
  await assert.rejects(
    () => OCR.runWithStall(async () => {
      await new Promise((resolve) => setTimeout(resolve, 300));
      return 'read';
    }, { stallMs: 40 }),
    /timeout/,
  );
});

// The deadline has to be on the real path, not on the helper that wraps it, so this goes
// through recognise itself. A start that hangs has to run out: before the fix the asset
// check sat outside the watch and never returned.
// Bounded, so that a deadline attached to the wrong phase fails this test instead of
// hanging the run: without the fix the asset check is outside the watch and never returns.
test('recognise fails at the deadline when the asset check hangs', { timeout: 3000 }, async () => {
  await assert.rejects(
    () => OCR.recognise({ name: 'label.jpg' }, {
      stallMs: 40,
      steps: { assertAssets: () => new Promise(() => {}) },
    }),
    /timeout/,
  );
});

// The worker's whole life belongs to the outer deadline. These two are the leaks that
// follow when it does not: a read that times out while the worker is running, and a
// start that loses the race and builds one anyway.
test('a read that times out leaves no live worker', () => withBaseUri(async () => {
  const terminated = [];
  const worker = { recognize: () => new Promise(() => {}), terminate: () => terminated.push('worker') };
  await assert.rejects(() => OCR.recognise({}, {
    stallMs: 40,
    steps: {
      assertAssets: async () => {},
      prepareImage: async () => ({}),
      loadTesseract: async () => ({ createWorker: async () => worker }),
    },
  }), /timeout/);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(terminated, ['worker'], 'the worker the caller no longer holds is terminated');
}));

test('a start that loses the race never builds a worker', () => withBaseUri(async () => {
  let built = 0;
  await assert.rejects(() => OCR.recognise({}, {
    stallMs: 40,
    steps: {
      assertAssets: async () => {},
      prepareImage: () => new Promise((resolve) => setTimeout(resolve, 80)),
      loadTesseract: async () => ({
        createWorker: async () => {
          built += 1;
          return { recognize: async () => ({ data: {} }), terminate: async () => {} };
        },
      }),
    },
  }), /timeout/);
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.equal(built, 0, 'nothing was constructed after the caller gave up');
}));

// The one slow test in this file, and it has to be slow: the bug was a flat twenty-second
// cap on creation, so a scaled-down deadline would not have caught it. A phone fetching
// the core and the language data over a slow connection is the case this protects, and
// it reports progress the whole way, which is what the stall watch is for.
test('a creation slower than the old twenty-second cap succeeds while it reports progress',
  { timeout: 90000 }, () => withBaseUri(async () => {
    const slice = 100;
    const total = OCR.STALL_TIMEOUT_MS + 1500;
    const worker = { recognize: async () => ({ data: { text: 'sucre', confidence: 90 } }), terminate: async () => {} };
    const result = await OCR.recognise({ name: 'label.jpg' }, {
      stallMs: OCR.STALL_TIMEOUT_MS,
      steps: {
        assertAssets: async () => {},
        prepareImage: async () => ({}),
        loadTesseract: async () => ({
          createWorker: async (lang, oem, config) => {
            for (let waited = 0; waited < total; waited += slice) {
              await new Promise((resolve) => setTimeout(resolve, slice));
              if (config && config.logger) config.logger({ status: 'loading language traineddata' });
            }
            return worker;
          },
        }),
      },
    });
    assert.equal(result.text, 'sucre', 'a creation that keeps reporting progress is not cut off');
  }));

// The ceiling is the number that has to be right, so it is checked against the download
// it exists for: every byte the manifest pins, at a slow-3G rate.
test('the creation ceiling covers a slow-3G download of every asset', () => {
  const bytes = MANIFEST.assets.reduce((sum, asset) => sum + asset.bytes, 0);
  const slow3gBytesPerSecond = 50 * 1024;
  const seconds = bytes / slow3gBytesPerSecond;
  assert.ok(OCR.CREATION_CEILING_MS >= seconds * 1000,
    `the ceiling must cover the ${Math.round(seconds)}s download at slow 3G, and it is ${OCR.CREATION_CEILING_MS}ms`);
});

// The recogniser reads the language data in full before it says anything, so creation has
// no progress to report: a stall deadline running during it would kill a download that is
// working. The ceiling owns that phase instead.
test('a creation slower than the stall deadline is not cut off, because it cannot report progress', () => withBaseUri(async () => {
  const result = await OCR.recognise({}, {
    stallMs: 40,
    steps: {
      assertAssets: async () => {},
      prepareImage: async () => ({}),
      loadTesseract: async () => ({
        createWorker: async () => {
          await new Promise((resolve) => setTimeout(resolve, 160));
          return { recognize: async () => ({ data: { text: 'sucre', confidence: 90 } }), terminate: async () => {} };
        },
      }),
    },
  });
  assert.equal(result.text, 'sucre', 'a download that cannot report progress is not mistaken for a wedged one');
}));

// The shape that breaks a single-timer design: one startup message, which is not a sign
// that recognition has begun, and then a long silence while the transfer works. The short
// deadline must not be running during creation, or this download is cut off a moment after
// it starts - which is worse than the flat cap it replaced, because it looks like progress.
test('one early progress message followed by a slow creation is not cut off by the short timer', () => withBaseUri(async () => {
  const result = await OCR.recognise({}, {
    stallMs: 40,
    steps: {
      assertAssets: async () => {},
      prepareImage: async () => ({}),
      loadTesseract: async () => ({
        createWorker: async (lang, oem, config) => {
          if (config && config.logger) config.logger({ status: 'loading tesseract core' });
          await new Promise((resolve) => setTimeout(resolve, 200));
          return { recognize: async () => ({ data: { text: 'sucre', confidence: 90 } }), terminate: async () => {} };
        },
      }),
    },
  });
  assert.equal(result.text, 'sucre', 'one startup message does not start the recognition timer');
}));

// Cleanup is cleanup: it cannot decide the outcome of a read that already succeeded, and it
// cannot leave a rejection behind for the process to find later.
test('a cleanup that hangs does not swallow a good result', { timeout: 5000 }, () => withBaseUri(async () => {
  const result = await OCR.recognise({}, {
    stallMs: 2000,
    steps: {
      assertAssets: async () => {},
      prepareImage: async () => ({}),
      loadTesseract: async () => ({
        createWorker: async () => ({
          recognize: async () => ({ data: { text: 'sucre', confidence: 90 } }),
          terminate: () => new Promise(() => {}),
        }),
      }),
    },
  });
  assert.equal(result.text, 'sucre', 'the result arrived, so the read returns it');
}));

test('a cleanup that rejects does not surface as an unhandled rejection', () => withBaseUri(async () => {
  const seen = [];
  const onRejection = (error) => seen.push(error);
  process.on('unhandledRejection', onRejection);
  try {
    const result = await OCR.recognise({}, {
      stallMs: 2000,
      steps: {
        assertAssets: async () => {},
        prepareImage: async () => ({}),
        loadTesseract: async () => ({
          createWorker: async () => ({
            recognize: async () => ({ data: { text: 'sucre', confidence: 90 } }),
            terminate: () => Promise.reject(new Error('worker already gone')),
          }),
        }),
      },
    });
    assert.equal(result.text, 'sucre');
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.deepEqual(seen, [], 'a rejected terminate is caught, not left to the process');
  } finally {
    process.removeListener('unhandledRejection', onRejection);
  }
}));

// The last cleanup path: the worker that arrives after the read has returned. Its terminate
// is cleanup like any other, so a rejection there is caught rather than left for the
// process to report as an unhandled rejection.
test('a late worker whose terminate rejects produces no unhandled rejection', () => withBaseUri(async () => {
  const seen = [];
  const onRejection = (error) => seen.push(error);
  process.on('unhandledRejection', onRejection);
  let release;
  const late = new Promise((resolve) => { release = resolve; });
  try {
    await assert.rejects(() => OCR.recognise({}, {
      stallMs: 20,
      steps: {
        assertAssets: async () => {},
        prepareImage: async () => ({}),
        creationCeilingMs: 40,
        loadTesseract: async () => ({ createWorker: () => late }),
      },
    }), /timeout/);
    release({ recognize: async () => ({ data: {} }), terminate: () => Promise.reject(new Error('late worker already gone')) });
    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.deepEqual(seen, [], 'the late worker was closed without leaving a rejection behind');
  } finally {
    process.removeListener('unhandledRejection', onRejection);
  }
}));

// The decode is raced against a deadline. When it loses, the bitmap still arrives later and
// holds the whole photo in memory, so it is closed rather than dropped.
test('a decode that loses the race releases its bitmap', async () => {
  const closed = [];
  let release;
  const late = { width: 20, height: 20, close: () => closed.push('bitmap') };
  global.createImageBitmap = () => new Promise((resolve) => { release = () => resolve(late); });
  try {
    await assert.rejects(() => OCR.prepareImage({ size: 10 }, { decodeTimeoutMs: 20 }));
    assert.deepEqual(closed, [], 'nothing to release while the bitmap is still on its way');
    release();
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(closed, ['bitmap'], 'the bitmap that lost the race is closed when it arrives');
  } finally {
    delete global.createImageBitmap;
  }
});
