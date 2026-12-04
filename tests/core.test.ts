import assert from 'node:assert/strict';
import test from 'node:test';
import { TtlCache } from '../src/server/cache.ts';
import { makeProxyImageUrl, validateExternalUrl } from '../src/server/parsers/utils.ts';

test('external URL validation accepts known source hosts', () => {
  const parsed = validateExternalUrl('https://api.remanga.org/api/v2/search/');
  assert.equal(parsed.hostname, 'api.remanga.org');
});

test('external URL validation blocks private and untrusted hosts', () => {
  assert.throws(() => validateExternalUrl('http://127.0.0.1/admin'));
  assert.throws(() => validateExternalUrl('http://192.168.1.10/'));
  assert.throws(() => validateExternalUrl('https://example.com/image.jpg'));
  assert.throws(() => validateExternalUrl('file:///etc/passwd'));
});

test('image proxy URLs are encoded and source-scoped', () => {
  const result = makeProxyImageUrl('https://img3.cdnlibs.org/covers/a b.jpg', 'mangalib');
  assert.ok(result);
  assert.match(result, /^\/api\/image\?source=mangalib&url=/);
  assert.ok(result.includes(encodeURIComponent('https://img3.cdnlibs.org/covers/a b.jpg')));
  assert.equal(makeProxyImageUrl('/relative/image.jpg', 'mangalib'), null);
  assert.equal(
    makeProxyImageUrl('//img3.cdnlibs.org/covers/a.jpg', 'mangalib'),
    `/api/image?source=mangalib&url=${encodeURIComponent('https://img3.cdnlibs.org/covers/a.jpg')}`,
  );
});

test('TTL cache stores values and coalesces concurrent loads', async () => {
  const cache = new TtlCache<string>(10_000, 2);
  let calls = 0;
  const loader = async () => {
    calls += 1;
    await new Promise((resolve) => setTimeout(resolve, 5));
    return 'result';
  };

  const [first, second] = await Promise.all([
    cache.getOrLoad('key', loader),
    cache.getOrLoad('key', loader),
  ]);
  assert.equal(first.value, 'result');
  assert.equal(second.value, 'result');
  assert.equal(calls, 1);

  const cached = await cache.getOrLoad('key', loader);
  assert.equal(cached.cacheHit, true);
  assert.equal(calls, 1);
});

test('MangaLib search preserves filter metadata from the upstream response', async () => {
  const { searchMangaLib } = await import('../src/server/parsers/mangalib.ts');
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({
    data: [{
      slug_url: '123--sample-title',
      rus_name: 'Тестовый тайтл',
      type: { label: 'Манга' },
      status: { label: 'Завершён' },
      rating: { average: '9.25', votes: 120 },
      ageRestriction: { label: '16+' },
      content_marking: ['Насилие', { label: 'Драма' }],
      is_licensed: true,
    }],
  }), { status: 200, headers: { 'content-type': 'application/json' } });

  try {
    const [item] = await searchMangaLib('Тестовый тайтл');
    assert.equal(item.title, 'Тестовый тайтл');
    assert.equal(item.type, 'Манга');
    assert.equal(item.status, 'Завершён');
    assert.equal(item.rating, 9.25);
    assert.equal(item.ratingVotes, 120);
    assert.equal(item.ageRating, '16+');
    assert.deepEqual(item.contentMarking, ['Насилие', 'Драма']);
    assert.equal(item.isLicensed, true);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('API errors expose a stable code and HTTP status', async () => {
  const { ApiError } = await import('../src/server/errors.ts');
  const error = new ApiError('Глава не найдена', 404, 'NOT_FOUND');
  assert.equal(error.status, 404);
  assert.equal(error.code, 'NOT_FOUND');
  assert.equal(error.message, 'Глава не найдена');
});

test('download metadata and error contracts are exported', async () => {
  const downloads = await import('../src/server/downloads.ts');
  assert.equal(typeof downloads.downloadChapter, 'function');
  assert.equal(typeof downloads.listStoredChapters, 'function');
  assert.equal(typeof downloads.deleteStoredChapter, 'function');
});
