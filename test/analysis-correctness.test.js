import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { extractTimestamps } from '../js/timeline.js';
import { WhitelistManager } from '../js/whitelistManager.js';
import { IOCAnalyzer } from '../js/iocAnalyzer.js';

const storageKey = 'ioc-hunter-whitelist';
function manager(data) {
  const values = new Map(data ? [[storageKey, JSON.stringify(data)]] : []);
  globalThis.localStorage = {
    getItem: key => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, value)
  };
  const list = new WhitelistManager();
  list.init();
  return list;
}

test('fractional ISO timestamps keep every source digit and the complete offset', () => {
  for (const [fraction, ms] of [['1', 100], ['12', 120], ['123', 123], ['123456', 123], ['000999', 0]]) {
    for (const [zone, hour] of [['+09:00', 19], ['Z', 10], ['-03:00', 7], ['', 10]]) {
      const raw = `2024-01-15T${String(hour).padStart(2, '0')}:30:45.${fraction}${zone}`;
      assert.deepEqual(extractTimestamps(raw), [{ raw, key: 1705314645000 + ms, hasYear: true, start: 0 }]);
    }
  }
});

test('an invalid or unfinished ISO timestamp never falls back to its valid-looking prefix', () => {
  for (const tail of ['.', '.Z', '.123+', '.123+09', '.123+0900', '.123+09:0', '.123+09:000',
    '.123+24:00', '.123+09:60', '.123Zjunk', '.123Z+09:00', '0', '.123.456']) {
    assert.deepEqual(extractTimestamps('2024-01-15T19:30:45' + tail), [], tail);
  }
  assert.deepEqual(extractTimestamps('2024-02-30T10:00:00.1Z'), []);
  assert.equal(extractTimestamps('[2024-01-15T19:30:45.1+09:00]')[0].start, 1);
});

test('fractional offsets sort and form the same millisecond keys in five timezones', () => {
  const text = '2024-01-15T19:30:45.123456+09:00 first\n2024-01-15T11:00:00Z second';
  const script = `import { extractTimestamps } from './js/timeline.js';
    console.log(JSON.stringify(extractTimestamps(${JSON.stringify(text)}).sort((a,b) => a.key-b.key)));`;
  const results = ['UTC', 'Asia/Tokyo', 'America/Los_Angeles', 'Pacific/Kiritimati', 'Europe/Paris'].map(TZ => {
    const child = spawnSync(process.execPath, ['--input-type=module', '-e', script], { env: { ...process.env, TZ }, encoding: 'utf8' });
    assert.equal(child.status, 0, child.stderr);
    return JSON.parse(child.stdout);
  });
  for (const result of results) {
    assert.deepEqual(result.map(item => item.key), [1705314645123, 1705316400000]);
    assert.equal(result[0].raw, text.split(' ')[0]);
  }
});

test('URL exclusions fold only scheme and host, and retain their entered spelling', () => {
  const list = manager();
  const value = 'HTTPS://User:Pass@EXAMPLE.COM/Safe?Key=Value#Fragment';
  assert.equal(list.add(value), true);
  assert.deepEqual(list.getAll(), [value]);
  assert.equal(list.contains('https://User:Pass@example.com/Safe?Key=Value#Fragment', 'url'), true);
  for (const changed of [value.replace('/Safe', '/safe'), value.replace('Key=', 'key='),
    value.replace('Value', 'value'), value.replace('Fragment', 'fragment'), value.replace('User:', 'user:')]) {
    assert.equal(list.contains(changed, 'url'), false, changed);
  }
  assert.equal(list.contains(value, 'domain'), false);
  list.add('hxxps[://]EXAMPLE[.]ORG/Safe?Key=Value');
  assert.equal(list.contains('https://example.org/Safe?Key=Value', 'url'), true);
  assert.equal(list.contains('https://example.org/safe?Key=Value', 'url'), false);
});

test('POSIX paths, flags and Bitcoin values keep significant case', () => {
  const list = manager();
  for (const [value, type] of [['/tmp/Safe', 'filePath'], ['flag{Safe}', 'flag'],
    ['1BoatSLRHtKNngkdXEeobR76b53LETtpyT', 'bitcoin']]) {
    assert.equal(list.add(value), true);
    assert.equal(list.contains(value, type), true);
    assert.equal(list.contains(value.toLowerCase(), type), false);
  }
});

test('network and identifier exclusions retain existing insensitive and defanged matching', () => {
  const list = manager();
  for (const [value, other, type] of [
    ['192[.]0[.]2[.]1', '192.0.2.1', 'ipv4'], ['2001:DB8::A', '2001:db8::a', 'ipv6'],
    ['EXAMPLE[.]COM', 'example.com', 'domain'], ['Admin[@]EXAMPLE.COM', 'admin@example.com', 'email'],
    ['ABCDEF0123456789ABCDEF0123456789', 'abcdef0123456789abcdef0123456789', 'hash'],
    ['CVE-2024-1234', 'cve-2024-1234', 'cve'], ['T1059.001', 't1059.001', 'mitre'],
    [String.raw`C:\Temp\Safe`, String.raw`c:\temp\safe`, 'filePath'],
    [String.raw`HKLM\Software\Safe`, String.raw`hklm\software\safe`, 'registryKey']
  ]) {
    assert.equal(list.add(value), true, value);
    assert.equal(list.contains(other, type), true, other);
    assert.equal(list.remove(value), true);
  }
});

test('typed exclusions affect statistics, highlighting and export data consistently', () => {
  const list = manager();
  list.add('https://example.com/Safe');
  list.add('/tmp/Safe');
  const analyzer = new IOCAnalyzer();
  analyzer.setWhitelistManager(list);
  const result = analyzer.analyze('https://example.com/Safe https://example.com/safe /tmp/Safe /tmp/safe');
  assert.deepEqual(result.matches.map(item => item.value), ['https://example.com/safe', '/tmp/safe']);
  for (const type of ['url', 'filePath']) {
    assert.equal(result.stats[type].filtered, 1);
    assert.equal(result.stats[type].total, 1);
  }
  assert.equal((result.highlighted.match(/<span /g) || []).length, 2);
  list.setEnabled(false);
  assert.equal(analyzer.analyze('https://example.com/Safe').matches.length, 1);
});

test('saving and loading retains case, type and the enabled setting', () => {
  const list = manager();
  list.add('HTTPS://EXAMPLE.COM/Safe?Key=Value');
  list.add('/tmp/Safe');
  list.setEnabled(false);
  const data = JSON.parse(localStorage.getItem(storageKey));
  assert.equal(data.version, 2);
  const restored = manager(data);
  assert.deepEqual(restored.getAll(), list.getAll());
  assert.equal(restored.isEnabled(), false);
  restored.setEnabled(true);
  assert.equal(restored.contains('/tmp/safe', 'filePath'), false);
  assert.equal(restored.contains('https://example.com/Safe?Key=Value', 'url'), true);
});

test('legacy insensitive entries remain active; lossy entries stay pending until explicitly re-added', () => {
  const list = manager({ whitelist: ['example.com', '192.0.2.1', String.raw`hklm\software\safe`,
    'https://example.com/safe', '/tmp/safe', 'flag{safe}'], enabled: false });
  assert.equal(list.isEnabled(), false);
  list.setEnabled(true);
  assert.equal(list.contains('EXAMPLE.COM', 'domain'), true);
  assert.equal(list.contains(String.raw`HKLM\Software\Safe`, 'registryKey'), true);
  assert.equal(list.contains('https://example.com/safe', 'url'), false);
  assert.equal(list.contains('/tmp/safe', 'filePath'), false);
  assert.deepEqual(list.getPendingReview(), ['https://example.com/safe', '/tmp/safe', 'flag{safe}']);
  const restored = manager(JSON.parse(localStorage.getItem(storageKey)));
  assert.deepEqual(restored.getPendingReview(), list.getPendingReview());
  restored.add('https://example.com/Safe');
  assert.deepEqual(restored.getPendingReview(), ['/tmp/safe', 'flag{safe}']);
  assert.equal(restored.contains('https://example.com/Safe', 'url'), true);
  assert.equal(restored.contains('https://example.com/safe', 'url'), false);
  restored.removePending('/tmp/safe');
  restored.removePending('flag{safe}');
  assert.deepEqual(restored.getPendingReview(), []);
});

test('invalid or partial entries cannot silently exclude an IOC', () => {
  const list = manager();
  for (const value of ['', 'not an IOC', 'see example.com', 'example.com extra', null, 3]) {
    assert.equal(list.isValid(value), false);
    assert.equal(list.add(value), false);
  }
  const restored = manager({ version: 2, whitelist: [{ type: 'domain', value: '/tmp/Safe' }, null, 3] });
  assert.deepEqual(restored.getAll(), []);
});

test('an unknown saved version is retained without guessing exclusions or rewriting it', () => {
  const data = { version: 3, whitelist: ['example.com', { type: 'url', value: 'https://example.com/Safe' }] };
  const list = manager(data);
  assert.equal(list.contains('example.com', 'domain'), false);
  assert.deepEqual(list.getAll(), []);
  assert.deepEqual(list.getPendingReview(), ['example.com', 'https://example.com/Safe']);
  assert.deepEqual(JSON.parse(localStorage.getItem(storageKey)), data);
});
