/**
 * The marks tas draws, for the browser.
 *
 * A port of seal() and crest() in src/utils/ui.js, so the mark this page shows
 * for a file is the one `tas push` shows for the same bytes.
 * tests/site.test.js holds the two together.
 */
(function (root) {
  'use strict';

  var encoder = new TextEncoder();

  function sha256(value) {
    var bytes = typeof value === 'string' ? encoder.encode(value) : value;
    return crypto.subtle.digest('SHA-256', bytes).then(function (buffer) { return new Uint8Array(buffer); });
  }

  function hex(bytes) {
    return Array.prototype.map.call(bytes, function (byte) { return byte.toString(16).padStart(2, '0'); }).join('');
  }

  /** OKLCH to RGB: every hue comes out equally bright. */
  function colour(hue) {
    var lightness = 0.69, chroma = 0.17;
    var a = chroma * Math.cos(hue * Math.PI / 180);
    var b = chroma * Math.sin(hue * Math.PI / 180);
    var l = Math.pow(lightness + 0.3963377774 * a + 0.2158037573 * b, 3);
    var m = Math.pow(lightness - 0.1055613458 * a - 0.0638541728 * b, 3);
    var s = Math.pow(lightness - 0.0894841775 * a - 1.291485548 * b, 3);
    var channels = [
      4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
      -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
      -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s
    ].map(function (linear) {
      var value = Math.min(1, Math.max(0, linear));
      return Math.round(255 * (value <= 0.0031308 ? 12.92 * value : 1.055 * Math.pow(value, 1 / 2.4) - 0.055));
    });
    return 'rgb(' + channels.join(', ') + ')';
  }

  /** Two related colours from the first bytes of a digest. */
  function palette(seed) {
    var hue = ((seed[0] << 8) | seed[1]) % 360;
    return [colour(hue), colour(hue + 45 + (seed[2] % 60))];
  }

  /** Eight columns for a file's SHA-256 in hex: a height from 0 to 3 and a colour each. */
  function seal(hash) {
    return sha256(String(hash)).then(function (seed) {
      var colours = palette(seed);
      var levels = [seed[3] % 4, seed[4] % 4, seed[5] % 4, 1 + (seed[6] % 3)];
      if (levels.every(function (level) { return level === levels[3]; })) levels[1] = (levels[1] + 1) % 4;
      var half = levels.map(function (level, index) {
        return { level: level, colour: colours[seed[10 + index] % 3 === 0 ? 1 : 0] };
      });
      return half.concat(half.slice().reverse());
    });
  }

  /** A vault's crest: 16 by 8 pixels, each one a colour or null. */
  function crest(id) {
    return Promise.all([sha256(String(id)), sha256(id + ':pixels')]).then(function (digests) {
      var colours = palette(digests[0]);
      var more = digests[1];
      var filled = function (x, y) {
        var distance = Math.hypot((7.5 - x) / 7.6, (3.5 - y) / 4);
        if (distance > 1.02) return false;
        var bit = (more[(y * 8 + x) % 32] >> (y >> 2)) & 7;
        return distance > 0.8 ? bit > 1 : bit > 3 - (x > 5 ? 1 : 0);
      };
      var pixels = [];
      for (var y = 0; y < 8; y++) {
        var half = [];
        for (var x = 0; x < 8; x++) {
          var colourIndex = more[((y >> 1) * 8 + x + 5) % 32] % 4 === 0 ? 1 : 0;
          half.push(filled(x, y) ? colours[colourIndex] : null);
        }
        pixels.push(half.concat(half.slice().reverse()));
      }
      return pixels;
    });
  }

  root.tasSeal = { sha256: sha256, hex: hex, palette: palette, seal: seal, crest: crest };
})(typeof window === 'undefined' ? globalThis : window);
