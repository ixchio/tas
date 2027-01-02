/*
 * The page's moving parts. Nothing here sends anything anywhere: the file you
 * drop is read, hashed and drawn in this tab.
 */
(function () {
  'use strict';

  var tas = window.tasSeal;
  var calm = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  var subtle = window.crypto && window.crypto.subtle;
  var NOISE = '░▒▓█▚▞▙▟▛▜';
  // For the whole page: no solid block, which turns big headlines into plain bars.
  var STATIC = '░▒▓▚▞▙▟▛▜';
  var SVG = 'http://www.w3.org/2000/svg';

  var $ = function (selector, root) { return (root || document).querySelector(selector); };
  var $$ = function (selector, root) { return Array.prototype.slice.call((root || document).querySelectorAll(selector)); };
  var pick = function (list) { return list[Math.floor(Math.random() * list.length)]; };
  var noise = function (length) { var out = ''; while (out.length < length) out += pick(NOISE); return out; };

  /** Names come from your disk: never let one move the text around. */
  var clean = function (text) { return String(text).replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, '�'); };

  function size(value) {
    if (!value) return '0 B';
    var units = ['B', 'KB', 'MB', 'GB'];
    var unit = Math.min(Math.floor(Math.log(value) / Math.log(1024)), units.length - 1);
    var amount = value / Math.pow(1024, unit);
    return (unit === 0 || amount >= 100 ? Math.round(amount) : amount.toFixed(1)) + ' ' + units[unit];
  }

  /** Run `tick` every `ms` while the element is on screen. */
  function whileVisible(element, ms, tick) {
    var timer = null;
    if (!('IntersectionObserver' in window)) return;
    new IntersectionObserver(function (entries) {
      var seen = entries[0].isIntersecting;
      if (seen && !timer) timer = setInterval(function () { if (!document.hidden && !tgView.on) tick(); }, ms);
      if (!seen && timer) { clearInterval(timer); timer = null; }
    }).observe(element);
  }

  // ---------- marks ----------

  function rect(x, y, width, height, fill) {
    var node = document.createElementNS(SVG, 'rect');
    node.setAttribute('x', x);
    node.setAttribute('y', y);
    node.setAttribute('width', width);
    node.setAttribute('height', height);
    node.style.fill = fill;
    return node;
  }

  function drawSeal(svg, columns) {
    svg.textContent = '';
    columns.forEach(function (column, x) {
      if (column.level) svg.appendChild(rect(x, 2 - column.level / 2, 1, column.level / 2, column.colour));
    });
  }

  function newSeal(text) {
    var svg = document.createElementNS(SVG, 'svg');
    svg.setAttribute('viewBox', '0 0 8 2');
    svg.setAttribute('class', 'mark seal');
    svg.setAttribute('aria-hidden', 'true');
    tas.sha256(text).then(function (digest) { return tas.seal(tas.hex(digest)); })
      .then(function (columns) { drawSeal(svg, columns); });
    return svg;
  }

  /** Every pixel shows static for a moment, then settles. */
  function assemble(svg, pixels) {
    var cells = [];
    svg.textContent = '';
    pixels.forEach(function (row, y) {
      row.forEach(function (colour, x) {
        var node = rect(x, y, 1, 1, calm ? colour || 'none' : 'none');
        svg.appendChild(node);
        cells.push({ node: node, colour: colour, at: 150 + Math.random() * 800 });
      });
    });
    if (calm) return;
    var start = null;
    requestAnimationFrame(function frame(now) {
      if (!svg.contains(cells[0].node)) {
        cells.forEach(function (cell) { cell.node.style.fill = cell.colour || 'none'; });
        return;
      }
      start = start || now;
      var busy = false;
      cells.forEach(function (cell) {
        if (now - start >= cell.at) cell.node.style.fill = cell.colour || 'none';
        else { busy = true; cell.node.style.fill = Math.random() < 0.45 ? 'var(--faint)' : 'none'; }
      });
      if (busy) requestAnimationFrame(frame);
    });
  }

  /** Part static, part text: sweeps left to right, into static (on) or out of it. */
  function mix(text, ratio, on) {
    var chars = Array.from(text);
    var edge = Math.ceil(chars.length * ratio);
    return chars.map(function (char, index) {
      var noisy = on ? index < edge : index >= edge;
      return noisy && !/\s/.test(char) ? pick(STATIC) : char;
    }).join('');
  }

  // ---------- headings arrive as static and resolve, like a pull ----------

  var settle = [];
  if (!calm && 'IntersectionObserver' in window) {
    $$('h2').forEach(function (heading) {
      var node = heading.firstChild;
      var text = node.nodeValue;
      var watcher = new IntersectionObserver(function (entries) {
        if (!entries[0].isIntersecting || tgView.on) return;
        watcher.disconnect();
        var start = null;
        var handle = requestAnimationFrame(function frame(now) {
          start = start || now;
          var ratio = Math.min(1, (now - start) / 700);
          node.nodeValue = ratio < 1 ? mix(text, ratio, false) : text;
          if (ratio < 1) handle = requestAnimationFrame(frame);
          else heading.removeAttribute('aria-label');
        });
        heading.setAttribute('aria-label', text);
        settle.push(function () { cancelAnimationFrame(handle); node.nodeValue = text; heading.removeAttribute('aria-label'); });
      }, { threshold: 0.9 });
      watcher.observe(heading);
    });
  }

  // ---------- Telegram's view ----------

  var tgView = (function () {
    var button = $('.switch');
    var banner = $('.banner');
    var status = $('.announce');
    var zones = [$('main'), $('footer')];
    var view = { on: false };
    var saved = null;
    var marks = null;
    var frame = 0;
    var shimmer = null;
    var title = document.title;

    function collect() {
      var nodes = [];
      zones.forEach(function (zone) {
        var walker = document.createTreeWalker(zone, NodeFilter.SHOW_TEXT);
        var node;
        while ((node = walker.nextNode())) {
          if (node.nodeValue.trim() && !node.parentNode.closest('svg, script, style, noscript')) {
            nodes.push({ node: node, text: node.nodeValue });
          }
        }
      });
      var range = document.createRange();
      nodes.forEach(function (item) {
        range.selectNodeContents(item.node);
        var top = range.getBoundingClientRect().top;
        item.delay = Math.max(0, Math.min(1, top / window.innerHeight)) * 420;
      });
      return nodes;
    }

    function sweep(on) {
      var start = null;
      cancelAnimationFrame(frame);
      function step(now) {
        start = start || now;
        var busy = false;
        saved.forEach(function (item) {
          var ratio = calm ? 1 : Math.max(0, Math.min(1, (now - start - item.delay) / 450));
          if (ratio < 1) busy = true;
          item.node.nodeValue = ratio === 1 && !on ? item.text : mix(item.text, ratio, on);
        });
        if (busy) frame = requestAnimationFrame(step);
        else if (!on) saved = null;
      }
      frame = requestAnimationFrame(step);
    }

    function greyMarks(on) {
      if (on) {
        marks = $$('.mark').map(function (svg) {
          var kept = Array.prototype.slice.call(svg.childNodes);
          var box = svg.viewBox.baseVal;
          svg.textContent = '';
          if (box.height === 2) {
            for (var x = 0; x < 8; x++) { var h = (1 + Math.floor(Math.random() * 3)) / 2; svg.appendChild(rect(x, 2 - h, 1, h, 'var(--faint)')); }
          } else {
            for (var y = 0; y < box.height; y++) {
              for (var i = 0; i < box.width; i++) if (Math.random() < 0.5) svg.appendChild(rect(i, y, 1, 1, 'var(--faint)'));
            }
          }
          return { svg: svg, kept: kept };
        });
      } else if (marks) {
        marks.forEach(function (mark) {
          mark.svg.textContent = '';
          mark.kept.forEach(function (node) { mark.svg.appendChild(node); });
        });
        marks = null;
      }
    }

    view.set = function (on) {
      if (on === view.on) return;
      view.on = on;
      button.classList.add('used');
      // A heading caught half way would otherwise be saved as its own text.
      settle.splice(0).forEach(function (finish) { finish(); });
      if (on && !saved) saved = collect();
      button.setAttribute('aria-pressed', String(on));
      document.documentElement.classList.toggle('tg-view-on', on);
      banner.hidden = !on;
      zones.forEach(function (zone) { zone.inert = on; });
      greyMarks(on);
      document.title = on ? 'chunk-000000.tas' : title;
      status.textContent = on ? 'The page is now static, the way Telegram sees a file. Press Escape to read it again.' : 'The page can be read again.';
      clearInterval(shimmer);
      sweep(on);
      if (on && !calm) {
        shimmer = setInterval(function () {
          for (var i = 0; i < 14 && saved; i++) {
            var item = pick(saved);
            item.node.nodeValue = mix(item.text, 1, true);
          }
        }, 160);
      }
    };

    button.addEventListener('click', function () { view.set(!view.on); });
    $('button', banner).addEventListener('click', function () { view.set(false); button.focus(); });
    document.addEventListener('keydown', function (event) { if (event.key === 'Escape' && view.on) { view.set(false); button.focus(); } });
    $$('.show-telegram').forEach(function (other) {
      other.addEventListener('click', function () { view.set(true); button.focus(); });
    });
    return view;
  })();

  // ---------- copy ----------

  $$('[data-copy]').forEach(function (button) {
    button.addEventListener('click', function () {
      var done = function (word) {
        button.textContent = word;
        setTimeout(function () { button.textContent = 'copy'; }, 1600);
      };
      if (!navigator.clipboard) return done('select it');
      navigator.clipboard.writeText(button.dataset.copy).then(function () { done('copied'); }, function () { done('select it'); });
    });
  });

  if (!tas || !subtle) {
    // Hashing needs a secure page. Without it the machine would only sit there.
    $('.machine').hidden = true;
    return;
  }

  // ---------- the crest ----------

  (function () {
    var button = $('.crest');
    var note = $('.crest-note');
    var svg = $('svg', button);
    var lines = [
      'Not yours. Yours is born when you run tas init.',
      'Nobody owns that one. Press again.',
      'Cute. Still not a backup.',
      'There are more of these than you will ever press.'
    ];
    var pressed = 0;
    tas.crest('tas').then(function (pixels) { assemble(svg, pixels); });
    button.addEventListener('click', function () {
      var id = tas.hex(crypto.getRandomValues(new Uint8Array(8)));
      note.textContent = lines[pressed++ % lines.length];
      tas.crest(id).then(function (pixels) { assemble(svg, pixels); });
    });
  })();

  // ---------- feed it a file ----------

  (function () {
    var machine = $('.machine');
    var input = $('input', machine);
    var drop = $('.drop', machine);
    var seal = $('.you-view .seal', machine);
    var name = $('.you-view .name', machine);
    var length = $('.you-view .size', machine);
    var sha = $('.you-view .sha', machine);
    var static_ = $('.tg-view .grey', machine);
    var pieces = $('.tg-view .size', machine);
    var bytes = $('.tg-view .bytes', machine);
    var flip = $('.flip', machine);
    var verdict = $('.verdict', machine);
    var limit = 200 * 1024 * 1024;
    var key = null;
    var turn = 0;
    var file = null;

    function sample() {
      var out = new Uint8Array(2202009);
      for (var i = 0, state = 22; i < out.length; i++) { state = (state * 48271) % 2147483647; out[i] = state & 255; }
      return { name: 'definitely_final_v7.pdf', bytes: out };
    }

    function peek(data) {
      key = key || subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt']);
      return key.then(function (made) {
        return subtle.encrypt({ name: 'AES-GCM', iv: crypto.getRandomValues(new Uint8Array(12)) }, made, data.subarray(0, 20));
      }).then(function (out) { return tas.hex(new Uint8Array(out).subarray(0, 20)).replace(/../g, '$& ').trim(); });
    }

    function show() {
      var mine = ++turn;
      var current = file;
      var chunks = Math.max(1, Math.ceil(current.bytes.length / (19 * 1024 * 1024)));
      name.textContent = clean(current.name);
      length.textContent = size(current.bytes.length);
      static_.textContent = noise(8);
      pieces.textContent = 'tas:c1:42:1/' + chunks;
      tas.sha256(current.bytes).then(function (digest) {
        var hash = tas.hex(digest);
        return tas.seal(hash).then(function (columns) {
          if (mine !== turn) return;
          drawSeal(seal, columns);
          sha.textContent = 'sha-256 ' + hash.slice(0, 16) + '…';
        });
      });
      peek(current.bytes).then(function (hex) {
        if (mine === turn) bytes.textContent = 'inside: ' + hex + ' … (real AES-256-GCM, made here with a throwaway key)';
      });
      flip.disabled = !current.bytes.length;
    }

    function take(chosen) {
      if (!chosen || tgView.on) return;
      if (chosen.size > limit) {
        verdict.textContent = 'That is a big one. This page stops at 200 MB so your tab survives.';
        return;
      }
      verdict.textContent = 'Reading it, right here in your tab…';
      chosen.arrayBuffer().then(function (buffer) {
        file = { name: chosen.name, bytes: new Uint8Array(buffer) };
        verdict.textContent = 'That is its mark. Run tas push on it and you will see the same one.';
        show();
        machine.scrollIntoView({ block: 'nearest' });
      }).catch(function () { verdict.textContent = 'Your browser could not read that one.'; });
    }

    input.addEventListener('change', function () { take(input.files[0]); input.value = ''; });
    $('.sample button').addEventListener('click', function () {
      file = sample();
      verdict.textContent = 'Back to the sample. It has been final seven times.';
      show();
    });
    flip.addEventListener('click', function () {
      if (!file.bytes.length) return;
      var copy = file.bytes.slice();
      var at = Math.floor(Math.random() * copy.length);
      copy[at] ^= 1;
      file = { name: file.name, bytes: copy };
      verdict.textContent = 'Flipped one bit in byte ' + (at + 1).toLocaleString('en-US') + '. Whole new mark. tas would refuse to call it the same file.';
      show();
    });
    // A file dropped anywhere on the page lands in the machine instead of opening in the browser.
    ['dragenter', 'dragover'].forEach(function (type) {
      window.addEventListener(type, function (event) { event.preventDefault(); drop.classList.add('over'); });
    });
    window.addEventListener('dragleave', function (event) { if (!event.relatedTarget) drop.classList.remove('over'); });
    window.addEventListener('drop', function (event) {
      event.preventDefault();
      drop.classList.remove('over');
      if (event.dataTransfer && event.dataTransfer.files.length) take(event.dataTransfer.files[0]);
    });

    file = sample();
    show();
    whileVisible(machine, 160, function () { if (!calm) static_.textContent = noise(8); });
  })();

  // ---------- the live lines, as tas draws them ----------

  $$('.live').forEach(function (line) {
    var label = line.dataset.name;
    var total = Number(line.dataset.size);
    var sealing = line.dataset.direction === 'seal';
    var chars = Array.from(label);
    var held = [];
    var colours = ['var(--ink)', 'var(--ink)'];
    var step = 0;

    function draw(ratio) {
      var edge = Math.round(ratio * chars.length);
      line.textContent = '';
      chars.forEach(function (char, index) {
        if (sealing ? index >= edge : index < edge) { line.append(char); return; }
        if (!held[index] || Math.random() < 0.25) held[index] = { glyph: pick(NOISE), colour: colours[Math.random() < 0.3 ? 1 : 0] };
        var cell = document.createElement('span');
        cell.textContent = held[index].glyph;
        cell.style.color = held[index].colour;
        line.append(cell);
      });
      var details = document.createElement('span');
      details.className = 'dim';
      details.textContent = '  ' + String(Math.floor(ratio * 100)).padStart(3) + '%  ' + size(total * ratio) + ' of ' + size(total);
      line.append(details);
    }

    tas.sha256(label).then(tas.palette).then(function (made) { colours = made; draw(0.6); });
    if (!calm) {
      whileVisible(line, 90, function () {
        step = (step + 1) % 48;
        draw(Math.min(1, step / 32));
      });
    }
  });

  // ---------- time travel ----------

  (function () {
    var box = $('.time');
    var slider = $('input', box);
    var ticks = $$('.ticks button', box);
    var command = $('.cmd code', box);
    var list = $('.vault', box);
    var story = $('.story', box);
    var moments = [
      {
        label: 'last tuesday',
        command: 'tas mount ~/tuesday --at "last tuesday"',
        story: 'Everything as it was, in a read only folder. Nothing gets uploaded to do this.',
        files: [['thesis.docx', '2.1 MB', 'thesis 1'], ['budget.xlsx', '38 KB', 'budget 1'], ['photos/goa.jpg', '3.4 MB', 'goa'], ['photos/cake.jpg', '2.8 MB', 'cake']]
      },
      {
        label: 'yesterday',
        command: 'tas restore thesis.docx --at "yesterday"',
        story: 'The whole thesis is back, with the same mark it had yesterday. That is how you know it is the real one.',
        files: [['thesis.docx', '2.4 MB', 'thesis 2'], ['budget.xlsx', '41 KB', 'budget 2'], ['photos/goa.jpg', '3.4 MB', 'goa'], ['photos/cake.jpg', '2.8 MB', 'cake']]
      },
      {
        label: 'now',
        command: 'tas ls',
        story: 'Oh no. thesis.docx is 4 KB of regret and the photos are gone. Drag the slider left.',
        files: [['thesis.docx', '4.0 KB', 'thesis 3'], ['budget.xlsx', '41 KB', 'budget 2']]
      }
    ];

    function show(index) {
      var moment = moments[index];
      slider.value = index;
      slider.setAttribute('aria-valuetext', moment.label);
      ticks.forEach(function (tick, i) { tick.setAttribute('aria-current', String(i === index)); });
      command.textContent = moment.command;
      story.textContent = moment.story;
      list.textContent = '';
      moment.files.forEach(function (entry) {
        var item = document.createElement('li');
        var label = document.createElement('span');
        var length = document.createElement('span');
        label.className = 'name';
        label.textContent = entry[0];
        length.className = 'size';
        length.textContent = entry[1];
        item.append(newSeal(entry[2]), label, length);
        list.append(item);
      });
    }

    slider.addEventListener('input', function () { show(Number(slider.value)); });
    ticks.forEach(function (tick, index) { tick.addEventListener('click', function () { show(index); }); });
    show(2);
  })();

  // ---------- bins ----------

  $$('.bin').forEach(function (bin) {
    var fill = function () { bin.textContent = [noise(7), noise(7), noise(7), noise(7)].join('\n'); };
    fill();
    if (!calm) whileVisible(bin, 700 + Math.random() * 500, fill);
  });

  console.log('Looking for the server? There is no server. npm install -g @nightowne/tas-cli');
})();
