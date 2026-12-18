import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const asset = name => readFileSync(new URL('../webapp/' + name, import.meta.url));
test('Converge assets cover dark and light views and both mobile icon types', () => {
  const html = asset('index.html').toString();
  const css = asset('styles.css').toString();
  assert.match(html, /class="brand-lockup"/);
  for (const name of ['virelia-lockup-dark.svg', 'virelia-lockup-light.svg', 'virelia-mark.svg', 'virelia-mark-on-light.svg']) {
    assert.ok(css.includes('/'+name));
    assert.match(asset(name).toString(), /<svg /);
  }
  const {icons} = JSON.parse(asset('manifest.webmanifest'));
  for (const size of [192,512]) {
    for (const purpose of ['any','maskable']) {
      const icon = icons.find(i=>i.purpose === purpose && i.sizes === size+'x'+size);
      const png = asset(icon.src.slice(1).split('?')[0]);
      assert.equal(png.readUInt32BE(16), size);
      assert.equal(png.readUInt32BE(20), size);
    }
  }
});
