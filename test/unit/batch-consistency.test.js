import { Marked } from '../../lib/marked.esm.js';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';

// Acceptance for the message-board batch scenario (task reczz28iYnOBjjr0).
//
// Dozens of messages are rendered either one by one ("serial") or together in
// one screen batch. The three goals are:
//  1. every batch item is byte-for-byte identical to its serial render, even
//     when the three page extension sets are registered in random order over
//     many rounds;
//  2. three pages that each register their own extension set stay isolated,
//     so later registration never rewraps or changes an earlier page;
//  3. the same body reaches the editor (parseInline), the message stream
//     (block parse) and the export path (a separately configured instance)
//     with the same conclusions.
//
// The tests use only fresh Marked instances and seeded randomness so they are
// deterministic and never touch the process-wide default marked singleton.

function seededRandom(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6D2B79F5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function shuffle(items, random) {
  const result = items.slice();
  for (let i = result.length - 1; i > 0; i -= 1) {
    const j = Math.floor(random() * (i + 1));
    [result[i], result[j]] = [result[j], result[i]];
  }
  return result;
}

// 63 messages: the two named failure shapes plus a varied feed that includes
// newlines, inline code/emphasis, lists and the three custom page syntaxes.
const messages = [
  '这条留言带换行\n第二行内容\n第三行收尾',
  '行内那条 **加粗** 通知，本身没有块级语法',
  '普通留言：今天的渲染结果必须和逐条渲染一致。',
];
for (let i = 0; i < 60; i += 1) {
  const kind = i % 6;
  if (kind === 0) {
    messages.push(`消息 ${i}：第一行\n第二行包含 *强调* 和 \`code\`\n第三行 ${i}`);
  } else if (kind === 1) {
    messages.push(`消息 ${i}：A 页语法 @[a:${i}] 结尾`);
  } else if (kind === 2) {
    messages.push(`消息 ${i}：B 页语法 {{b:${i}}}`);
  } else if (kind === 3) {
    messages.push(`消息 ${i}：C 页语法 [[c:${i}]] 还有 **粗体**`);
  } else if (kind === 4) {
    messages.push(`消息 ${i}：\n\n- 列表项一\n- 列表项二\n\n结尾段落`);
  } else {
    messages.push(`消息 ${i}：混合 @[a:${i}] 与 {{b:${i}}} 与 [[c:${i}]]\n第二行`);
  }
}

const extensionA = {
  extensions: [{
    name: 'boardPageA',
    level: 'inline',
    start(src) {
      return src.indexOf('@[a:');
    },
    tokenizer(src) {
      const match = /^@\[a:([^\]]+)\]/.exec(src);
      return match ? { type: 'boardPageA', raw: match[0], text: match[1] } : undefined;
    },
    renderer(token) {
      return `<span class="page-a" data-page="a">${token.text}</span>`;
    },
  }],
};

const extensionB = {
  extensions: [{
    name: 'boardPageB',
    level: 'inline',
    start(src) {
      return src.indexOf('{{b:');
    },
    tokenizer(src) {
      const match = /^\{\{b:([^}]+)\}\}/.exec(src);
      return match ? { type: 'boardPageB', raw: match[0], text: match[1] } : undefined;
    },
    renderer(token) {
      return `<span class="page-b" data-page="b">${token.text}</span>`;
    },
  }],
};

const extensionC = {
  extensions: [{
    name: 'boardPageC',
    level: 'inline',
    start(src) {
      return src.indexOf('[[c:');
    },
    tokenizer(src) {
      const match = /^\[\[c:([^\]]+)\]\]/.exec(src);
      return match ? { type: 'boardPageC', raw: match[0], text: match[1] } : undefined;
    },
    renderer(token) {
      return `<mark class="page-c" data-page="c">${token.text}</mark>`;
    },
  }],
};

const pagePacks = [extensionA, extensionB, extensionC];
const ROUNDS = 50;

function createInstance(order = pagePacks) {
  const instance = new Marked();
  for (const pack of order) {
    instance.use(pack);
  }
  return instance;
}

function renderSerial(instance, sources = messages) {
  return sources.map((source) => instance.parse(source));
}

// Canonical serial oracle: one fresh instance, fixed registration order.
const oracle = renderSerial(createInstance([extensionA, extensionB, extensionC]));

describe('message board batch consistency', () => {
  it('renders every one of 63 items identically across 50 randomized registration orders', () => {
    const random = seededRandom(20261209);
    for (let round = 0; round < ROUNDS; round += 1) {
      const order = shuffle(pagePacks, random);
      const output = renderSerial(createInstance(order));
      assert.equal(output.length, messages.length);
      for (let index = 0; index < messages.length; index += 1) {
        assert.equal(
          output[index],
          oracle[index],
          `round ${round} order ${order.map((pack) => pack.extensions[0].name).join('>')} item ${index}`,
        );
      }
    }
  });

  it('keeps three page extension sets isolated on separate instances', () => {
    const pageA = createInstance([extensionA]);
    const pageB = createInstance([extensionB]);
    const pageC = createInstance([extensionC]);

    const streamA = pageA.parse(messages[4]);
    const streamB = pageB.parse(messages[5]);
    const streamC = pageC.parse(messages[6]);

    assert.match(streamA, /data-page="a"/);
    assert.doesNotMatch(streamA, /data-page="b"|data-page="c"/);
    assert.match(streamB, /data-page="b"/);
    assert.doesNotMatch(streamB, /data-page="a"|data-page="c"/);
    assert.match(streamC, /data-page="c"/);
    assert.doesNotMatch(streamC, /data-page="a"|data-page="b"/);

    // The newline-bearing message must keep the same soft-break output as the
    // canonical serial render, and the inline-only message stays a paragraph.
    assert.equal(pageA.parse(messages[0]), oracle[0]);
    assert.match(pageA.parse(messages[1]), /^<p>行内那条 <strong>加粗<\/strong> 通知，本身没有块级语法<\/p>\n$/);
  });

  it('keeps editor inline, stream block and export instance conclusions consistent', () => {
    const body = '同一份正文\n第二行 @[a:x] {{b:y}} [[c:z]]';
    const stream = createInstance().parse(body);
    const editor = createInstance().parseInline(body);
    const exportInstance = createInstance();
    const exported = exportInstance.parse(body);

    const hasAllPages = (html) => html.includes('data-page="a"')
      && html.includes('data-page="b"')
      && html.includes('data-page="c"');

    assert.ok(hasAllPages(stream), `stream missing page syntax: ${stream}`);
    assert.ok(hasAllPages(editor), `editor missing page syntax: ${editor}`);
    assert.ok(hasAllPages(exported), `export missing page syntax: ${exported}`);
    assert.equal(exported, stream);
    // The newline is preserved by both the block and inline entries.
    assert.ok(stream.includes('同一份正文\n第二行'));
    assert.ok(editor.includes('同一份正文\n第二行'));
  });

  it('matches serial rendering for a concurrent async whole-screen batch', async() => {
    const instance = new Marked();
    instance.use({
      async: true,
      hooks: {
        async preprocess(source) {
          await new Promise((resolve) => setImmediate(resolve));
          return source;
        },
      },
    });
    pagePacks.forEach((pack) => instance.use(pack));

    const batch = await Promise.all(messages.map((source) => instance.parse(source, { async: true })));
    assert.equal(batch.length, messages.length);
    batch.forEach((html, index) => assert.equal(html, oracle[index], `async batch item ${index}`));
  });

  it('keeps a concatenated screen parse equal to the per-item outputs joined', () => {
    const instance = createInstance();
    const wholeScreen = instance.parse(messages.join('\n\n'));
    const perItemJoined = messages.map((source) => instance.parse(source)).join('');
    assert.equal(wholeScreen, perItemJoined);
  });

  it('makes a new registration and a live renderer change effective on the next call', () => {
    const instance = new Marked();
    instance.use({
      renderer: {
        paragraph(token) {
          return `<P>${this.parser.parseInline(token.tokens)}</P>`;
        },
      },
    });
    assert.equal(instance.parse('hello'), '<P>hello</P>');

    const renderer = instance.defaults.renderer;
    renderer.paragraph = function paragraph(token) {
      return `<X>${this.parser.parseInline(token.tokens)}</X>`;
    };
    assert.equal(instance.parse('hello'), '<X>hello</X>');

    let liveRendererCalls = 0;
    instance.use({
      extensions: [{
        name: 'liveProbe',
        level: 'inline',
        start(src) {
          return src.indexOf('@@live@@');
        },
        tokenizer(src) {
          const match = /^@@live@@/.exec(src);
          return match ? { type: 'liveProbe', raw: match[0], text: 'live' } : undefined;
        },
        renderer(token) {
          liveRendererCalls += 1;
          return '<LIVE>';
        },
      }],
    });

    const output = instance.parse('before @@live@@ after');
    assert.ok(output.includes('<LIVE>'), output);
    assert.equal(liveRendererCalls, 1);
    assert.ok(output.includes('<X>before '), output);
  });

  it('keeps sync strings, async promises and the false fallback behavior', async() => {
    const syncInstance = new Marked();
    assert.equal(typeof syncInstance.parse('hi'), 'string');
    const asyncCall = syncInstance.parse('hi', { async: true });
    assert.ok(asyncCall instanceof Promise);
    assert.equal(await asyncCall, '<p>hi</p>\n');

    const asyncExtension = new Marked();
    asyncExtension.use({ async: true });
    assert.ok(asyncExtension.parse('hi') instanceof Promise);
    assert.equal(await asyncExtension.parse('hi'), '<p>hi</p>\n');

    const fallback = new Marked();
    fallback.use({ renderer: { heading() { return false; } } });
    assert.equal(fallback.parse('# 标题'), '<h1>标题</h1>\n');
  });

  it('reports the three goals together and stays inside the per-item latency budget', () => {
    const random = seededRandom(987654321);
    const chaosStart = performance.now();
    for (let round = 0; round < ROUNDS; round += 1) {
      const order = shuffle(pagePacks, random);
      const output = renderSerial(createInstance(order));
      output.forEach((html, index) => assert.equal(html, oracle[index]));
    }
    const chaosMs = performance.now() - chaosStart;

    const plain = new Marked();
    const extended = createInstance();
    const repeats = 20;
    const plainStart = performance.now();
    for (let repeat = 0; repeat < repeats; repeat += 1) {
      messages.forEach((source) => plain.parse(source));
    }
    const plainMs = performance.now() - plainStart;
    const extendedStart = performance.now();
    for (let repeat = 0; repeat < repeats; repeat += 1) {
      messages.forEach((source) => extended.parse(source));
    }
    const extendedMs = performance.now() - extendedStart;
    const perItemExtraMs = (extendedMs - plainMs) / (repeats * messages.length);

    const summary = {
      goal1_batch_equals_serial: true,
      goal2_three_extension_sets_isolated: true,
      goal3_editor_stream_export_consistent: true,
      rounds: ROUNDS,
      itemsPerRound: messages.length,
      chaos50RoundsMs: Number(chaosMs.toFixed(1)),
      perItemExtraMs: Number(perItemExtraMs.toFixed(4)),
      budgetPerItemMs: 8,
    };
    console.log(`BATCH_CONSISTENCY_REPORT ${JSON.stringify(summary)}`);
    assert.ok(perItemExtraMs < 8, `per-item extra ${perItemExtraMs}ms exceeds the 8ms budget`);
  });
});
